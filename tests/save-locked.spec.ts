import { test, expect, Page } from '@playwright/test';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.join(__dirname, '..', 'cipher-bridge');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

//--------------------------------------------------------------------------
// Background: waiting for the unlock
//--------------------------------------------------------------------------

// The background scripts, talking to a stand-in for Cipher with a safe that can be locked
const loadBackground = () => {
    const app = { locked: true, running: true, run: 1, paired: true, unlockRequests: 0, silent: false, saved: [] as string[],
        entries: [] as object[] };
    const stored: Record<string, any> = {};
    const timers: { callback: () => void, delay: number }[] = [];
    let port: any;

    const context: any = vm.createContext({
        console: { log: () => {}, debug: () => {} },
        URL,
        clearTimeout,
        atob,
        btoa,
        crypto: webcrypto,
        // The wait for the unlock is the only long timer, and is run by hand
        setTimeout: (callback: () => void, delay = 0) => delay > 60000
            ? timers.push({ callback, delay })
            : setTimeout(callback, delay),
    });
    context.self = context;

    let server: any;
    let clientKey: any;

    const answer = (request: any) => {
        const { keepassClient, nacl } = loaded;
        const nonce = keepassClient.incrementedNonce(request.nonce);
        if (request.action === 'change-public-keys') {
            clientKey = nacl.util.decodeBase64(request.publicKey);
            return { action: request.action, success: 'true', version: '2.7.0', nonce,
                publicKey: nacl.util.encodeBase64(server.publicKey) };
        }

        if (app.locked) {
            app.unlockRequests += request.triggerUnlock === 'true' ? 1 : 0;
            return { action: request.action, errorCode: 1, error: 'Database not opened' };
        }

        const message = JSON.parse(nacl.util.encodeUTF8(nacl.box.open(nacl.util.decodeBase64(request.message),
            nacl.util.decodeBase64(request.nonce), clientKey, server.secretKey)));
        if (request.action === 'set-login') {
            app.saved.push(message.login);
        }

        const entries = request.action === 'get-logins' ? app.entries : undefined;
        const reply = { entries, success: 'true', version: '2.7.0', nonce, hash: app.paired ? 'abc' : 'other', error: '' };
        const encrypted = nacl.box(nacl.util.decodeUTF8(JSON.stringify(reply)), nacl.util.decodeBase64(nonce),
            clientKey, server.secretKey);
        return { action: request.action, message: nacl.util.encodeBase64(encrypted), nonce };
    };

    const connectNative = () => {
        const listeners: Record<string, any> = {};
        const run = app.run;
        let gone = false;
        port = {
            listeners,
            onMessage: { addListener: (callback: any) => listeners.message = callback },
            onDisconnect: { addListener: (callback: any) => listeners.disconnect = callback },
            disconnect: () => gone = true,
            postMessage: (request: any) => setTimeout(() => {
                if (gone) {
                    return;
                }

                if (!app.running || run !== app.run) {
                    gone = true;
                    listeners.disconnect();
                    return;
                }

                // As when the proxy has not noticed that Cipher has quit
                if (app.silent && request.action === 'generate-password') {
                    app.running = false;
                    return;
                }

                listeners.message(answer(request));
            }),
        };
        return port;
    };

    Object.assign(context, {
        browser: {
            i18n: { getMessage: (key: string) => key },
            runtime: { connectNative, lastError: null },
            storage: {
                local: { get: async () => ({ keyRing: { abc: { id: 'Browser', key: 'key' } } }), set: async () => {} },
                session: {
                    get: async (key?: string) => key ? { [key]: stored[key] } : { ...stored },
                    set: async (items: object) => Object.assign(stored, items),
                    remove: async (key: string) => delete stored[key],
                },
            },
            tabs: { query: async () => [], sendMessage: async () => {} },
        },
        browserAction: { showDefault: () => {} },
        navigator: { locks: { request: async (_name: string, callback: any) => callback() } },
        page: { settings: {}, clearAllLogins: () => {}, getLoginId: async () => undefined },
        httpAuth: {},
        tabs: { tabList: new Map(), getTabFromId: () => ({}), updateTabValues: () => {} },
        logError: () => {},
        logDebug: () => {},
        debugLogMessage: () => {},
    });

    for (const file of [ 'background/nacl.min.js', 'background/nacl-util.min.js', 'common/global.js',
        'background/client.js', 'background/keepass.js', 'background/credentials.js', 'background/event.js' ]) {
        vm.runInContext(source(file), context, { filename: file });
    }

    const loaded = vm.runInContext('({ keepass, keepassClient, nacl, credentials, kpxcEvent, isSameSite })', context);
    server = loaded.nacl.box.keyPair();

    const unlock = () => {
        app.locked = false;
        port.listeners.message({ action: 'database-unlocked' });
    };

    return { ...loaded, app, stored, timers, unlock, port: () => port };
};

const tab = { id: 1 };
const login = [ null, 'alice', 'secret', 'https://example.com' ];

// Until the background scripts have checked for themselves, and are left waiting
const armed = (keepass: any) => expect.poll(() => [ ...keepass.unlockWaiters ].some((waiter: any) => waiter.waiting))
    .toBe(true);

test('Waiting for the unlock asks Cipher for it and ends when the safe is opened', async () => {
    const { keepass, app, unlock } = loadBackground();
    await keepass.reconnect();
    expect(await keepass.updateCredentials(tab, login)).toBe('locked');
    expect(app.unlockRequests).toBe(0);

    const unlocked = keepass.waitForUnlock(tab);
    await armed(keepass);
    expect(app.unlockRequests).toBeGreaterThan(0);

    unlock();
    expect(await unlocked).toBe(true);
    expect(await keepass.updateCredentials(tab, login)).toBe('created');
    expect(app.saved).toEqual([ 'alice' ]);
    expect(keepass.unlockWaiters.size).toBe(0);
});

test('Waiting for the unlock ends at once when the safe is open', async () => {
    const { keepass, app } = loadBackground();
    app.locked = false;
    await keepass.reconnect();
    expect(await keepass.waitForUnlock(tab)).toBe(true);
    expect(app.unlockRequests).toBe(0);
});

test('Waiting for the unlock times out', async () => {
    const { keepass, timers } = loadBackground();
    await keepass.reconnect();
    const unlocked = keepass.waitForUnlock(tab);
    await armed(keepass);

    expect(timers.map(timer => timer.delay)).toEqual([ 120000 ]);
    timers[0].callback();
    expect(await unlocked).toBe(false);
    expect(keepass.unlockWaiters.size).toBe(0);
});

test('Cipher restarted and locked is waited for like any locked safe', async () => {
    const { keepass, app, unlock } = loadBackground();
    app.locked = false;
    await keepass.reconnect();
    app.run++;
    app.locked = true;

    const unlocked = keepass.waitForUnlock(tab);
    await armed(keepass);
    expect(app.unlockRequests).toBeGreaterThan(0);
    unlock();
    expect(await unlocked).toBe(true);
});

test('Waiting for the unlock is given up without Cipher', async () => {
    const { keepass, app, port } = loadBackground();
    app.running = false;
    expect(await keepass.waitForUnlock(tab)).toBe(false);

    // Cipher quits during the wait
    app.running = true;
    await keepass.reconnect();
    const unlocked = keepass.waitForUnlock(tab);
    await armed(keepass);
    port().listeners.disconnect();
    expect(await unlocked).toBe(false);
});

test('Opening a safe that is not paired ends the wait without saving', async () => {
    const { keepass, app, unlock } = loadBackground();
    await keepass.reconnect();
    const unlocked = keepass.waitForUnlock(tab);
    await armed(keepass);
    app.paired = false;
    unlock();
    expect(await unlocked).toBe(false);
});

test('A password request that Cipher never answers ends', async () => {
    const { keepass, app } = loadBackground();
    app.locked = false;
    app.silent = true;
    await keepass.reconnect();
    keepass.featuresList = { passwordGenerator: true };
    expect(await keepass.generatePassword(tab)).toBeUndefined();
    expect(keepass.isKeePassXCAvailable).toBe(false);
});

test('A login waiting for the unlock is kept with its tab', async () => {
    const { credentials } = loadBackground();
    await credentials.setSubmittedCredentials(tab, [ true, 'alice', 'secret', 'https://example.com', [],
        { awaitingUnlock: true, database: 'abc' } ]);
    expect(await credentials.getSubmittedCredentials(tab)).toMatchObject({ username: 'alice', awaitingUnlock: true,
        database: 'abc', unchecked: false });
    await credentials.setSubmittedCredentials(tab, [ true, 'alice', 'secret', 'https://example.com', [] ]);
    expect(await credentials.getSubmittedCredentials(tab)).toMatchObject({ awaitingUnlock: false });
    await credentials.clearSubmittedCredentials(tab);
});

// The site and the login of one submitted while the safe was locked
const page = (url: string) => ({ id: 1, url });
const submit = (credentials: any, password = 'secret') => credentials.setSubmittedCredentials(tab,
    [ true, 'alice', password, 'https://login.example.com/form', [], { unchecked: true } ]);

test('A login submitted while locked is looked up after the unlock', async () => {
    const { keepass, credentials, app, unlock } = loadBackground();
    await keepass.reconnect();
    await submit(credentials);
    const www = page('https://www.example.com/home');

    // Not while locked, and without asking for the unlock
    expect(await credentials.checkSubmittedCredentials(www)).toBeUndefined();
    expect(app.unlockRequests).toBe(0);

    unlock();
    await expect.poll(() => keepass.isAssociated()).toBe(true);
    // Not on another site either, where it is kept
    expect(await credentials.checkSubmittedCredentials(page('https://other.test/'))).toBeUndefined();
    expect(await credentials.getSubmittedCredentials(tab)).toMatchObject({ unchecked: true });

    // New: offered, and once only
    expect(await credentials.checkSubmittedCredentials(www)).toMatchObject({ username: 'alice', oldCredentials: [] });
    expect(await credentials.checkSubmittedCredentials(www)).toBeUndefined();

    // Changed
    app.entries = [ { login: 'alice', password: 'old', uuid: 'u1' } ];
    await submit(credentials);
    expect(await credentials.checkSubmittedCredentials(www)).toMatchObject({ oldCredentials: app.entries });

    // In the safe already
    app.entries = [ { login: 'alice', password: 'secret', uuid: 'u1' } ];
    await submit(credentials);
    expect(await credentials.checkSubmittedCredentials(www)).toBeUndefined();
    expect(await credentials.getSubmittedCredentials(tab)).toBeUndefined();
});

test('A login is marked as not looked up when the safe turns out not to be open', async () => {
    const { keepass, credentials, app } = loadBackground();
    await keepass.reconnect();
    const args = [ true, 'alice', 'secret', 'https://example.com', [] ];
    await credentials.setSubmittedCredentials(tab, args);
    expect(await credentials.getSubmittedCredentials(tab)).toMatchObject({ unchecked: true });

    app.locked = false;
    await keepass.updateDatabase();
    await credentials.setSubmittedCredentials(tab, args);
    expect(await credentials.getSubmittedCredentials(tab)).toMatchObject({ unchecked: false });
});

test('A saved login is not kept, even if the page is gone', async () => {
    const { keepass, credentials, app } = loadBackground();
    app.locked = false;
    await keepass.reconnect();
    await credentials.setSubmittedCredentials(tab, [ true, 'alice', 'secret', 'https://example.com', [],
        { awaitingUnlock: true } ]);
    expect(await keepass.addCredentials(tab, [ 'alice', 'secret', 'https://example.com' ])).toBe('created');
    expect(await credentials.getSubmittedCredentials(tab)).toBeUndefined();
});

test('Kept logins expire after the service worker has been stopped', async () => {
    const { credentials, stored, timers } = loadBackground();
    const now = Date.now();
    stored['1'] = { submitted: true, password: 'secret', time: now - 6 * 60 * 1000 };
    stored['2'] = { submitted: true, password: 'secret', time: now - 2 * 60 * 1000 };
    await credentials.restoreTimers();
    await expect.poll(() => Object.keys(stored)).toEqual([ '2' ]);

    expect(timers).toHaveLength(1);
    expect(timers[0].delay).toBeGreaterThan(170 * 1000);
    expect(timers[0].delay).toBeLessThanOrEqual(180 * 1000);
    timers[0].callback();
    await expect.poll(() => Object.keys(stored)).toEqual([]);
});

test('Hosts are told apart by site', async () => {
    const { isSameSite } = loadBackground();
    for (const [ first, second, same ] of [
        [ 'https://example.com/a', 'http://example.com/b', true ],
        [ 'https://login.example.com', 'https://www.example.com', true ],
        [ 'https://login.dhl.de', 'https://www.dhl.de', true ],
        [ 'https://a.shop.co.uk', 'https://shop.co.uk', true ],
        [ 'https://shop.co.uk', 'https://other.co.uk', false ],
        [ 'https://example.com', 'https://notexample.com', false ],
        [ 'https://example.com', 'https://example.org', false ],
        [ 'http://192.168.1.1', 'http://192.168.1.1:8080', true ],
        [ 'http://192.168.1.1', 'http://10.0.1.1', false ],
        [ 'http://[::1]', 'http://[::2]', false ],
        [ 'http://nas', 'http://router', false ],
        [ 'https://example.com', undefined, false ],
    ] as const) {
        expect(isSameSite(first, second), `${first} ${second}`).toBe(same);
    }
});

//--------------------------------------------------------------------------
// Page: the save banner
//--------------------------------------------------------------------------

const scripts = JSON.parse(source('manifest.json')).content_scripts[0].js
    .filter((file: string) => file !== 'common/browser-polyfill.min.js');

const entries = [
    { login: 'alice', password: 'old', name: 'Example', uuid: 'u1', group: 'Root' },
    { login: 'bob', password: 'other', name: 'Example 2', uuid: 'u2', group: 'Root' },
];

// The content scripts on a page, talking to a stand-in for the background scripts
const openPage = async (page: Page, options: { submitted?: object, locked?: boolean, settings?: object } = {}) => {
    await page.route('**/*', (route) => {
        const { pathname } = new URL(route.request().url());
        // The banner's own style sheets, so that it is shown and can be clicked
        if (pathname.startsWith('/extension/css/')) {
            return route.fulfill({ contentType: 'text/css', body: source(pathname.slice('/extension/'.length)) });
        }

        return route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html><body>
            <form><input type="text" id="user" value="carol"><input type="password" id="pass" value="secret"></form>
        </body></html>` });
    });
    await page.goto('http://site.test/');

    // Submitted forms go to the background script itself
    await page.exposeFunction('background', async (kept: any, args: any[]) => {
        const { keepass, credentials, stored } = loadBackground();
        keepass.associated = { value: true, hash: 'abc' };
        if (kept) {
            stored['1'] = { ...kept, time: Date.now() };
        }

        const username = await credentials.submitCredentials(tab, args);
        return { username: username, kept: stored['1'] ?? null };
    });

    const messages = JSON.parse(source('_locales/en/messages.json'));
    await page.addScriptTag({ content: `
        const messages = ${JSON.stringify(messages)};
        window.app = {
            locked: ${!!options.locked},
            submitted: ${JSON.stringify(options.submitted ?? null)},
            sent: [],
            hash: 'abc',
            matches: ${JSON.stringify(entries)},
            waiters: [],
            settle(unlocked) {
                this.locked = !unlocked;
                this.waiters.splice(0).forEach(resolve => resolve(unlocked));
            },
        };
        const settings = Object.assign({ showLoginNotifications: true, showNotifications: true, sitePreferences: [],
            defaultGroup: '', autoRetrieveCredentials: true, saveDomainOnlyNewCreds: true, redirectAllowance: 3,
            showLoginFormIcon: false, useObserver: false }, ${JSON.stringify(options.settings ?? {})});
        const replies = {
            load_settings: () => settings,
            get_status: () => ({ keePassXCAvailable: true, databaseClosed: app.locked }),
            is_connected: () => true,
            is_iframe_allowed: () => true,
            get_connected_database: () => ({ count: 1, identifier: app.locked ? null : 'Browser',
                hash: app.locked ? null : app.hash }),
            check_submitted: () => {
                if (app.locked || !app.submitted?.unchecked) {
                    return undefined;
                }

                Object.assign(app.submitted, { unchecked: false, oldCredentials: app.matches });
                return app.submitted;
            },
            retrieve_credentials: () => app.locked ? [] : ${JSON.stringify(entries)},
            page_get_submitted: () => app.submitted,
            page_set_submitted: ([ submitted, username, password, url, oldCredentials, state ]) =>
                void (app.submitted = { submitted, username, password, url, oldCredentials, ...state }),
            page_submit: async args => {
                const result = await window.background(app.submitted, args);
                app.submitted = result.kept;
                return result.username;
            },
            page_clear_submitted: () => void (app.submitted = null),
            remove_credentials_from_tab_information: () => void (app.submitted = null),
            wait_for_unlock: () => app.locked ? new Promise(resolve => app.waiters.push(resolve)) : true,
            get_database_groups: () => app.locked ? [] : {
                groups: [ { name: 'Root', uuid: 'root', children: [] } ],
                defaultGroup: settings.defaultGroup, defaultGroupAlwaysAsk: false,
            },
            add_credentials: () => app.locked ? 'locked' : 'created',
            update_credentials: () => app.locked ? 'locked' : 'updated',
        };
        const listeners = [];
        window.browser = {
            i18n: { getMessage: (key, params) => (messages[key]?.message ?? key).replace('$1', [].concat(params)[0]) },
            runtime: {
                getURL: file => 'http://site.test/extension/' + file,
                sendMessage: async ({ action, args }) => {
                    app.sent.push([ action, args ]);
                    return replies[action]?.(args);
                },
                onMessage: { addListener: callback => listeners.push(callback) },
            },
            storage: { local: { get: async () => ({}), set: async () => {} } },
        };
    ` });

    // As one, so that all are there when the last of the setting up starts
    await page.addScriptTag({ content: scripts.map(source).join('\n;\n') });
};

const element = async (page: Page, selector: string) =>
    (await page.waitForFunction(`kpxcBanner.created && kpxcBanner.shadowSelector('${selector}')`)).asElement()!;
const click = async (page: Page, selector: string) => (await element(page, selector)).click();
const status = (page: Page) => page.evaluate(`kpxcBanner.shadowSelector('.banner-info-text')?.textContent`);
const sent = (page: Page, action: string) =>
    page.evaluate(`app.sent.filter(([ name ]) => name === '${action}').map(([ , args ]) => args)`) as Promise<any[]>;
const banners = (page: Page) => page.evaluate(`document.body.querySelectorAll(':scope > div').length`);

// The banner appears on an open safe, which is locked before a button is pressed
const showBanner = async (page: Page, username: string, list: object[] = entries) => {
    await openPage(page);
    await page.evaluate(`kpxc.databaseState = DatabaseState.UNLOCKED;
        kpxc.rememberCredentials('${username}', 'secret', 'http://site.test', ${JSON.stringify(list)})`);
    await element(page, '#kpxc-banner-btn-new');
    await page.evaluate('app.locked = true');
};

for (const [ name, button, action, username, list ] of [
    [ 'A new login', '#kpxc-banner-btn-new', 'add_credentials', 'carol', entries ],
    [ 'An update', '#kpxc-banner-btn-update', 'update_credentials', 'alice', [ entries[0] ] ],
] as const) {
    test(`${name} from a locked safe is saved after the unlock`, async ({ page }) => {
        await showBanner(page, username, [ ...list ]);
        await click(page, button);

        await expect.poll(() => status(page)).toBe('Unlock Cipher to save this login.');
        expect(await sent(page, action)).toEqual([]);
        expect(await page.evaluate('app.submitted')).toMatchObject({ username, password: 'secret', awaitingUnlock: true });

        await page.evaluate('app.settle(true)');
        await expect.poll(() => sent(page, action)).toHaveLength(1);
        await expect.poll(() => banners(page)).toBeLessThan(2);
        expect(await page.evaluate('app.submitted')).toBeNull();
        expect(await page.evaluate('kpxcBanner.created')).toBe(false);
    });

    test(`${name} is kept when the safe stays locked`, async ({ page }) => {
        await showBanner(page, username, [ ...list ]);
        await click(page, button);
        await page.evaluate('app.settle(false)');

        await expect.poll(() => status(page)).toBe('Not saved yet. Unlock Cipher, then try again.');
        expect(await page.evaluate('kpxcBanner.created')).toBe(true);
        expect(await page.evaluate('app.submitted')).toMatchObject({ username, awaitingUnlock: true });
        expect(await sent(page, action)).toEqual([]);

        // Trying again works
        await click(page, button);
        await page.evaluate('app.settle(true)');
        await expect.poll(() => sent(page, action)).toHaveLength(1);
    });
}

test('Pressing the button again while waiting saves once', async ({ page }) => {
    await showBanner(page, 'carol');
    await click(page, '#kpxc-banner-btn-new');
    await click(page, '#kpxc-banner-btn-new');
    await expect.poll(() => sent(page, 'wait_for_unlock')).toHaveLength(2);
    await page.evaluate('app.settle(true)');

    await expect.poll(() => page.evaluate('kpxcBanner.created')).toBe(false);
    expect(await sent(page, 'add_credentials')).toHaveLength(1);
});

test('Closing the banner while waiting gives the save up', async ({ page }) => {
    await showBanner(page, 'carol');
    await click(page, '#kpxc-banner-btn-new');
    await click(page, '#kpxc-banner-btn-dismiss');
    await expect.poll(() => page.evaluate('kpxcBanner.created')).toBe(false);
    await page.evaluate('app.settle(true)');
    await page.waitForTimeout(100);

    expect(await sent(page, 'add_credentials')).toEqual([]);
    expect(await page.evaluate('app.submitted')).toBeNull();
});

test('The choice among several entries waits for the unlock too', async ({ page }) => {
    await showBanner(page, 'alice');
    await click(page, '#kpxc-banner-btn-update');
    await page.evaluate('app.settle(true)');
    await page.evaluate('app.locked = false');
    // The list is open on an unlocked safe, which is locked again before an entry is chosen
    await element(page, 'a[entryId="0"]');
    await page.evaluate('app.locked = true');
    await click(page, 'a[entryId="0"]');
    await expect.poll(() => status(page)).toBe('Unlock Cipher to save this login.');
    expect(await sent(page, 'update_credentials')).toEqual([]);

    await page.evaluate('app.settle(true)');
    await expect.poll(() => sent(page, 'update_credentials')).toEqual([ [ 'u1', 'alice', 'secret', 'http://site.test' ] ]);
});

test('A login waiting for the unlock is offered again on the next page', async ({ page }) => {
    await openPage(page, { locked: true, submitted: { submitted: true, username: 'carol', password: 'secret',
        url: 'http://site.test', oldCredentials: [], awaitingUnlock: true, redirectCount: 5 } });
    await element(page, '#kpxc-banner-btn-new');
    expect(await banners(page)).toBe(1);
    expect(await page.evaluate('app.submitted')).not.toBeNull();

    await click(page, '#kpxc-banner-btn-new');
    await page.evaluate('app.settle(true)');
    await expect.poll(() => sent(page, 'add_credentials')).toHaveLength(1);
});

test('Saving from the context menu asks for the unlock first', async ({ page }) => {
    await openPage(page, { locked: true });
    await page.focus('#pass');
    await page.evaluate('void kpxc.rememberCredentialsFromContextMenu()');
    await expect.poll(() => sent(page, 'wait_for_unlock')).toHaveLength(1);
    expect(await banners(page)).toBe(1); // The notice

    await page.evaluate('app.settle(true)');
    await element(page, '#kpxc-banner-btn-new');
});

// Holds the answer to a message back until release() is called on the page
const hold = (page: Page, action: string) => page.evaluate(`app.locked = false;
    const send = browser.runtime.sendMessage;
    const held = new Promise(resolve => window.release = resolve);
    browser.runtime.sendMessage = async (message) => {
        const answer = await send(message);
        if (message.action === '${action}') {
            await held;
        }
        return answer;
    }`);

test('Pressing the button again while the login is being saved saves once', async ({ page }) => {
    await showBanner(page, 'carol');
    await hold(page, 'add_credentials');
    for (let i = 0; i < 4; i++) {
        await click(page, '#kpxc-banner-btn-new');
    }

    await expect.poll(() => sent(page, 'add_credentials')).toHaveLength(1);
    await page.evaluate('release()');
    await expect.poll(() => page.evaluate('kpxcBanner.created')).toBe(false);
    expect(await sent(page, 'add_credentials')).toHaveLength(1);
});

for (const [ name, button, saves ] of [
    [ 'after a save', '#kpxc-banner-btn-new', 1 ],
    [ 'after Cancel', '#kpxc-banner-btn-dismiss', 0 ],
] as const) {
    test(`Pressing the button while the banner closes ${name} does not save`, async ({ page }) => {
        await showBanner(page, 'carol');
        await hold(page, 'remove_credentials_from_tab_information');
        await click(page, button);
        await expect.poll(() => sent(page, 'remove_credentials_from_tab_information')).toHaveLength(1);

        // Still there until the background script has answered
        await click(page, '#kpxc-banner-btn-new');
        await page.waitForTimeout(200);
        await page.evaluate('release()');
        await expect.poll(() => page.evaluate('kpxcBanner.created')).toBe(false);
        expect(await sent(page, 'add_credentials')).toHaveLength(saves);
    });
}

test('Cancel before the login is on its way gives the save up', async ({ page }) => {
    await showBanner(page, 'carol');
    await hold(page, 'get_database_groups');
    await click(page, '#kpxc-banner-btn-new');
    await expect.poll(() => sent(page, 'get_database_groups')).toHaveLength(1);
    await click(page, '#kpxc-banner-btn-dismiss');
    await expect.poll(() => page.evaluate('kpxcBanner.created')).toBe(false);
    await page.evaluate('release()');
    await page.waitForTimeout(100);
    expect(await sent(page, 'add_credentials')).toEqual([]);
});

test('Going back from the entries before the update is on its way leaves the banner usable', async ({ page }) => {
    await showBanner(page, 'alice');
    await hold(page, 'retrieve_credentials');
    await click(page, '#kpxc-banner-btn-update');
    await click(page, 'a[entryId="0"]');
    await expect.poll(() => sent(page, 'retrieve_credentials')).not.toHaveLength(0);
    await click(page, '#kpxc-banner-btn-dismiss');
    await page.evaluate('release()');
    await page.waitForTimeout(100);
    expect(await sent(page, 'update_credentials')).toEqual([]);

    await click(page, '#kpxc-banner-btn-new');
    await expect.poll(() => sent(page, 'add_credentials')).toHaveLength(1);
});

test('A service worker stopped during the wait leaves the banner open', async ({ page }) => {
    await showBanner(page, 'carol');
    await page.evaluate(`window.send = browser.runtime.sendMessage;
        browser.runtime.sendMessage = message => message.action === 'wait_for_unlock'
            ? Promise.reject(new Error('The message channel closed')) : send(message)`);
    await click(page, '#kpxc-banner-btn-new');
    await expect.poll(() => status(page)).toBe('Not saved yet. Unlock Cipher, then try again.');
});

test('With another safe opened than before, the question is asked again', async ({ page }) => {
    await showBanner(page, 'alice', [ entries[0] ]);
    await click(page, '#kpxc-banner-btn-update');
    await page.evaluate(`app.hash = 'other'; app.matches = []; app.settle(true)`);

    // The entry to update is not in this one
    await expect.poll(() => page.evaluate(`app.sent.some(([ name ]) => name === 'check_submitted')
        && kpxcBanner.created && kpxcBanner.credentials.database`)).toBe('other');
    expect(await sent(page, 'update_credentials')).toEqual([]);
    await click(page, '#kpxc-banner-btn-new');
    await expect.poll(() => sent(page, 'add_credentials')).toHaveLength(1);
});

const held = { submitted: true, username: 'carol', password: 'secret', url: 'http://site.test', oldCredentials: [],
    unchecked: true, redirectCount: 5 };

test('A login submitted while locked is offered after the unlock, and not before', async ({ page }) => {
    await openPage(page, { locked: true, submitted: held });
    await expect.poll(() => sent(page, 'page_get_redirect_count')).toHaveLength(1);
    await page.waitForTimeout(200);
    expect(await banners(page)).toBe(0);
    expect(await page.evaluate('app.submitted')).toMatchObject({ unchecked: true });

    await page.evaluate(`app.locked = false; kpxc.detectDatabaseChange({ hash: { new: 'abc' }, connected: true })`);
    await element(page, '#kpxc-banner-btn-new');
    expect(await banners(page)).toBe(1);
    await click(page, '#kpxc-banner-btn-new');
    await expect.poll(() => sent(page, 'add_credentials')).toEqual([ [ 'carol', 'secret', 'http://site.test' ] ]);
});

test('A form submitted while locked is kept to be looked up', async ({ page }) => {
    await openPage(page, { locked: true });
    await page.waitForFunction('kpxcForm.savedForms.length > 0');
    await page.evaluate(`kpxcForm.activateCredentialBanner(
        kpxcForm.readCredentials('carol', [], document.querySelector('#pass')))`);
    // Stored, and so looked up only once the safe is open
    expect(await page.evaluate('app.submitted')).toMatchObject({ username: 'carol', password: 'secret', unchecked: true });
    expect(await banners(page)).toBe(0);
});

test('A login of another user does not get the name of the one still kept', async ({ page }) => {
    await openPage(page, { locked: true, submitted: { ...held, username: 'alice' } });
    await page.waitForFunction('kpxcForm.savedForms.length > 0');
    await page.evaluate(`document.forms[0].addEventListener('submit', e => e.preventDefault());
        document.forms[0].append(Object.assign(document.createElement('button'), { textContent: 'Log in' }))`);
    await page.click('button');
    await expect.poll(() => page.evaluate('app.submitted.username')).toBe('carol');
});

test('A page brought back by the browser drops a login dealt with on another page', async ({ page }) => {
    await showBanner(page, 'carol');
    const restore = `window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`;
    await page.evaluate(`app.submitted = { submitted: true }; ${restore}`);
    await page.waitForTimeout(100);
    expect(await page.evaluate('kpxcBanner.created')).toBe(true);

    await page.evaluate(`app.submitted = null; ${restore}`);
    await expect.poll(() => page.evaluate('kpxcBanner.created')).toBe(false);
});

// Submits the form of the page, which stays as after a failed login
const submitOnPage = async (page: Page, username: string, password: string) => {
    await page.evaluate(`{
        const form = document.forms[0];
        form.onsubmit = () => false;
        document.querySelector('#user').value = '${username}';
        document.querySelector('#pass').value = '${password}';
        const event = { isTrusted: true };
        kpxcForm.onSubmit.call(form, event);
        kpxcForm.onSubmitted(event);
    }`);
};
const bannerUser = (page: Page) =>
    page.evaluate(`kpxcBanner.created && kpxcBanner.shadowSelector('.information-username').textContent`);

test('The banner is for the last attempt on a page that stays', async ({ page }) => {
    await openPage(page);
    await page.waitForFunction('kpxcForm.savedForms.length > 0 && kpxc.credentials.length > 0');
    await submitOnPage(page, 'daev', 'typo');
    await expect.poll(() => bannerUser(page)).toBe('daev');
    await submitOnPage(page, 'dave', 'right');
    await expect.poll(() => bannerUser(page)).toBe('dave');
    expect(await banners(page)).toBe(1);

    await click(page, '#kpxc-banner-btn-new');
    await expect.poll(() => sent(page, 'add_credentials')).toEqual([ [ 'dave', 'right', 'http://site.test' ] ]);
});

test('The banner for a wrong password goes away with the saved one', async ({ page }) => {
    await openPage(page);
    await page.waitForFunction('kpxcForm.savedForms.length > 0 && kpxc.credentials.length > 0');
    await submitOnPage(page, 'alice', 'typo');
    await expect.poll(() => bannerUser(page)).toBe('alice');
    await submitOnPage(page, 'alice', 'old');
    await expect.poll(() => page.evaluate('kpxcBanner.created')).toBe(false);
    expect(await banners(page)).toBe(0);
    expect(await page.evaluate('app.submitted')).toBeNull();
});

test('The username of a first step outlives the saved logins of the next page', async ({ page }) => {
    await openPage(page, { submitted: { ...held, unchecked: false, password: '', username: 'carol' } });
    await expect.poll(() => sent(page, 'page_get_redirect_count')).toHaveLength(1);
    await page.waitForFunction('kpxc.credentials.length > 0');
    await page.waitForTimeout(200);
    expect(await page.evaluate('app.submitted')).toMatchObject({ username: 'carol' });
    expect(await banners(page)).toBe(0);
});

test('The username taken from the only saved login comes without its group', async ({ page }) => {
    await openPage(page);
    await page.evaluate(`kpxc.databaseState = DatabaseState.UNLOCKED;
        kpxc.rememberCredentials('', 'secret', 'http://site.test', ${JSON.stringify([ entries[0] ])})`);
    await expect.poll(() => bannerUser(page)).toBe('alice');
});

test('A login from another site is not offered as an update of the entries here', async ({ page }) => {
    await openPage(page, { submitted: { ...held, url: 'http://other.test', unchecked: false, isOtherSite: true } });
    await element(page, '#kpxc-banner-btn-new');
    expect(await page.evaluate(`kpxcBanner.shadowSelector('#kpxc-banner-btn-update').disabled`)).toBe(true);
    expect(await page.evaluate('kpxc.credentials.length')).toBe(2);
});

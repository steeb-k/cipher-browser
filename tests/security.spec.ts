import { test, expect } from '@playwright/test';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.join(__dirname, '..', 'keepassxc-browser');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// Runs extension scripts in a fresh context. Top-level constants are not
// properties of the context, so the wanted ones are handed out explicitly.
const load = (files: string[], names: string[], globals: Record<string, any>) => {
    const context: any = vm.createContext({ console, URL, setTimeout, clearTimeout, atob, btoa, ...globals });
    context.self ??= context;
    for (const file of files) {
        vm.runInContext(source(file), context, { filename: file });
    }

    return vm.runInContext(`({ ${names.join(', ')} })`, context);
};

//--------------------------------------------------------------------------
// Iframes
//--------------------------------------------------------------------------

const loadPage = (allowIframes = false) => load([ 'common/global.js', 'background/page.js' ], [ 'page' ], {
    browser: { storage: { local: { get: async () => ({}) } } },
    tabs: { getTabFromId: () => ({ allowIframes }) },
    logError: () => {},
}).page;

test('Background allows only same-origin iframes', async () => {
    const page = loadPage();
    const tab = { id: 1, url: 'https://www.example.com/login' };

    expect(await page.isIframeAllowed(tab, [ 'https://www.example.com/frame' ])).toBe(true);
    expect(await page.isIframeAllowed(tab, [ 'https://evil.example.com/frame' ])).toBe(false);
    expect(await page.isIframeAllowed(tab, [ 'https://example.com/frame' ])).toBe(false);
    expect(await page.isIframeAllowed(tab, [ 'http://www.example.com/frame' ])).toBe(false);
    expect(await page.isIframeAllowed(tab, [ 'https://www.example.com:8443/frame' ])).toBe(false);
    expect(await page.isIframeAllowed(tab, [ 'https://other.org/frame' ])).toBe(false);
    expect(await page.isIframeAllowed(tab, [ 'not a url' ])).toBe(false);
});

test('Site Preferences can still allow cross-origin iframes', async () => {
    const page = loadPage(true);
    expect(await page.isIframeAllowed({ id: 1, url: 'https://example.com/' }, [ 'https://other.org/' ])).toBe(true);
});

test('Credentials cached for a tab are not given to a frame from another origin', async () => {
    const tabData: any = { credentials: [] };
    const requested: string[] = [];
    const { page } = load([ 'common/global.js', 'background/page.js' ], [ 'page' ], {
        browser: { storage: { local: { get: async () => ({}) } } },
        tabs: { getTabFromId: () => tabData, updateTabValues: (_id: number, values: any) => Object.assign(tabData, values) },
        keepass: { retrieveCredentials: async (_tab: any, [ url ]: string[]) => {
            requested.push(url);
            return [ { login: url } ];
        } },
    });
    const tab = { id: 1, active: true };
    const retrieve = async (url: string) => (await page.retrieveCredentials(tab, [ url, url ]))[0].login;

    expect(await retrieve('https://example.com/login')).toBe('https://example.com/login');
    expect(await retrieve('https://example.com/frame')).toBe('https://example.com/login');
    expect(await retrieve('https://other.org/')).toBe('https://other.org/');
    expect(requested).toEqual([ 'https://example.com/login', 'https://other.org/' ]);
});

test('Content script asks the background even when the top window is readable', async () => {
    const script = source('content/keepassxc-browser.js');
    const start = script.indexOf('const isIframeAllowed = async function');
    const code = script.slice(start, script.indexOf('\n};\n', start) + 4);

    for (const answer of [ true, false ]) {
        const sent: any[] = [];
        const context = vm.createContext({
            self: { origin: 'https://sub.example.com' },
            window: {
                top: { location: { href: 'https://example.com/' } },
                self: { location: { host: 'sub.example.com' } },
                location: { href: 'https://sub.example.com/frame' },
            },
            logDebug: () => {},
            sendMessage: async (action: string, args: any) => {
                sent.push([ action, args ]);
                return action === 'is_iframe_allowed' ? answer : undefined;
            },
        });
        vm.runInContext(code, context);

        expect(await vm.runInContext('isIframeAllowed()', context)).toBe(answer);
        expect(JSON.stringify(sent)).toContain('["is_iframe_allowed",["https://sub.example.com/frame"]]');
    }
});

//--------------------------------------------------------------------------
// Error replies
//--------------------------------------------------------------------------

const loadClient = () => {
    const errors: any[] = [];
    const nativePort: any = {};
    const { keepass, keepassClient, nacl } = load(
        [ 'background/nacl.min.js', 'background/nacl-util.min.js', 'common/global.js', 'background/keepass.js', 'background/client.js' ],
        [ 'keepass', 'keepassClient', 'nacl' ],
        {
            crypto: webcrypto,
            ConnectionMethod: { NATIVE_MESSAGING: 'nativemessaging', WEBSOCKET: 'websocket' },
            browser: { storage: { local: { get: async () => ({ keyRing: {} }) } }, i18n: { getMessage: (key: string) => key } },
            navigator: { locks: { request: async (_name: string, callback: any) => callback() } },
            page: { settings: { connectionMethod: 'nativemessaging' } },
            tabs: { updateTabValues: (_id: number, values: any) => values.errorMessage && errors.push(values.errorMessage) },
            logError: () => {},
            debugLogMessage: () => {},
        });

    keepass.serverPublicKey = nacl.box.keyPair().publicKey;
    keepass.keyPair = nacl.box.keyPair();
    keepass.isConnected = true;
    keepass.keyRing = {};
    keepassClient.nativePort = nativePort;

    // Answer each request the way the application reports an error
    const replyWith = (reply: object) => {
        nativePort.postMessage = (request: any) => {
            setTimeout(() => keepassClient.onNativeMessage({ action: request.action, ...reply }));
        };
    };

    return { keepass, keepassClient, errors, replyWith };
};

const errorReplies: [string, object, string][] = [
    [ 'numeric code 0', { error: 'Entry has no password', errorCode: 0 }, 'Entry has no password' ],
    [ 'numeric code 0 without text', { error: '', errorCode: 0 }, 'errorMessageUnknown' ],
    [ 'string code', { error: '', errorCode: '6' }, 'errorMessageCanceled' ],
    [ 'unknown code', { errorCode: 999 }, 'errorMessageUnknown' ],
    [ 'success false', { success: 'false' }, 'errorMessageUnknown' ],
    [ 'no code', { error: 'Failed' }, 'Failed' ],
    [ 'no error text', { error: null, errorCode: 0 }, 'errorMessageUnknown' ],
    [ 'nothing but the action', {}, 'errorMessageUnknown' ],
];

for (const [ name, reply, message ] of errorReplies) {
    test(`Error reply completes the request: ${name}`, async () => {
        const { keepass, keepassClient, errors, replyWith } = loadClient();
        replyWith(reply);

        const nonce = keepassClient.getNonce();
        const result = await keepassClient.sendMessage('set-login', { id: 1 }, { action: 'set-login' }, nonce);

        expect(result).toBeUndefined();
        expect(errors).toEqual([ message ]);

        // Saving reports a failure to the banner
        keepass.testAssociation = async () => true;
        expect(await keepass.updateCredentials({ id: 1 }, [ null, 'u', 'p', 'https://example.com' ])).toBe('error');
    });
}

test('Error reply to the database hash request completes as a failure', async () => {
    const { keepass, errors, replyWith } = loadClient();
    replyWith({ error: 'Failed', errorCode: 0 });

    expect(await keepass.getDatabaseHash({ id: 1 })).toBe('');
    expect(keepass.isDatabaseClosed).toBe(true);
    expect(errors).toEqual([ 'Failed' ]);
});

test('Losing the connection completes pending requests', async () => {
    const { keepass, keepassClient, errors, replyWith } = loadClient();
    keepassClient.nativePort.postMessage = () => {};
    keepassClient.nativePort.disconnect = () => {};
    keepassClient.nativeConnect = () => {};

    const send = () => {
        const nonce = keepassClient.getNonce();
        return keepassClient.sendMessage('associate', { id: 1 }, { action: 'associate' }, nonce);
    };

    // Reconnecting from this side
    const pending = send();
    await new Promise(resolve => setTimeout(resolve));
    keepassClient.connectToNative();
    expect(await pending).toBeUndefined();
    expect(errors).toEqual([ 'errorMessageCanceled' ]);

    // A later error reply belongs to the later request
    replyWith({ error: 'Denied', errorCode: 6 });
    expect(await send()).toBeUndefined();
    expect(errors).toEqual([ 'errorMessageCanceled', 'Denied' ]);
});

//--------------------------------------------------------------------------
// Pairing
//--------------------------------------------------------------------------

for (const interrupted of [ false, true ]) {
    test(`Pairing refreshes the open page${interrupted ? ' after a status request timed out meanwhile' : ''}`, async () => {
        const sent: any[] = [];
        const cleared: string[] = [];
        const { keepass, keepassClient, nacl } = load(
            [ 'background/nacl.min.js', 'background/nacl-util.min.js', 'common/global.js', 'background/keepass.js', 'background/client.js' ],
            [ 'keepass', 'keepassClient', 'nacl' ],
            {
                crypto: webcrypto,
                ConnectionMethod: { NATIVE_MESSAGING: 'nativemessaging', WEBSOCKET: 'websocket' },
                browser: {
                    storage: { local: { get: async () => ({ keyRing: {} }), set: async () => {} } },
                    i18n: { getMessage: (key: string) => key },
                    tabs: { query: async ({ currentWindow }: any) => currentWindow ? [ { id: 1 } ] : [], sendMessage: async (id: number, message: any) => sent.push([ id, message ]) },
                },
                browserAction: { showDefault: () => {} },
                navigator: { locks: { request: async (_name: string, callback: any) => callback() } },
                page: { settings: { connectionMethod: 'nativemessaging' }, clearAllLogins: () => cleared.push('all') },
                tabs: { updateTabValues: () => {}, getTabFromId: () => ({}) },
                logError: () => {},
                debugLogMessage: () => {},
            });

        const server = nacl.box.keyPair();
        const reply = (request: any, fields: object) => {
            const nonce = keepassClient.incrementedNonce(request.nonce);
            const text = nacl.util.decodeUTF8(JSON.stringify({ success: 'true', version: '2.7.0', nonce, ...fields }));
            const message = nacl.box(text, nacl.util.decodeBase64(nonce), keepass.keyPair.publicKey, server.secretKey);
            keepassClient.onNativeMessage({ action: request.action, message: nacl.util.encodeBase64(message), nonce });
        };

        keepass.serverPublicKey = server.publicKey;
        keepass.keyPair = nacl.box.keyPair();
        keepass.isConnected = true;
        keepass.keyRing = {};

        // While the user is being asked, nothing else is answered
        let asking: any;
        const asked = new Promise<void>(resolve => {
            keepassClient.nativePort = {
                postMessage: (request: any) => {
                    if (request.action === 'associate') {
                        asking = request;
                        resolve();
                    } else if (!asking) {
                        setTimeout(() => reply(request, { hash: 'abc' }));
                    }
                },
            };
        });

        const associating = keepass.associate({ id: 1 });
        await asked;
        expect(await keepass.associate({ id: 1 })).toBe(0);
        if (interrupted) {
            expect(await keepass.getDatabaseHash({ id: 1 }, [ true ])).toBe('abc');
            expect(keepass.isKeePassXCAvailable).toBe(true);
        }
        expect(sent).toEqual([]);

        reply(asking, { hash: 'abc', id: 'Browser' });
        await associating;
        await expect.poll(() => sent.length).toBe(1);

        expect(sent[0][0]).toBe(1);
        expect(sent[0][1]).toMatchObject({ action: 'check_database_hash', hash: { new: 'abc' }, connected: true });
        expect(cleared).toEqual([ 'all' ]);
        expect(keepass.isAssociated()).toBe(true);
        expect(keepass.isConnected).toBe(true);
        expect(keepass.isDatabaseClosed).toBe(false);
        expect(Object.keys(keepass.keyRing)).toEqual([ 'abc' ]);
        expect(keepass.keyRing.abc.id).toBe('Browser');
        expect(keepass.isAssociating).toBe(false);
    });
}

test('A page hidden while the safe opens looks again when it reappears', async () => {
    const script = source('content/keepassxc-browser.js');
    const start = script.indexOf('kpxc.detectDatabaseChange = async function');
    const code = script.slice(start, script.indexOf('\n};\n', start) + 4);

    const listeners: any[] = [];
    let activated = 0;
    const context: any = vm.createContext({
        DatabaseState: { DISCONNECTED: 0, LOCKED: 1, UNLOCKED: 2 },
        document: { visibilityState: 'hidden', addEventListener: (...args: any[]) => listeners.push(args) },
        kpxc: { clearAllFromPage: () => {}, triggerActivatedTab: () => activated++ },
        kpxcIcons: { switchIcons: () => {} },
    });
    vm.runInContext(code, context);
    await context.kpxc.detectDatabaseChange({ hash: { old: '', new: 'abc' }, connected: true });

    expect(listeners).toHaveLength(1);
    expect(listeners[0][0]).toBe('visibilitychange');
    expect(listeners[0][2]).toMatchObject({ once: true });
    listeners[0][1]();
    expect(activated).toBe(1);
});

//--------------------------------------------------------------------------
// Submitted credentials
//--------------------------------------------------------------------------

test('A content script can remove the submitted credentials of its tab', async () => {
    const stored = new Map<string, any>();
    const { kpxcEvent } = load([ 'background/credentials.js', 'background/event.js' ], [ 'kpxcEvent' ], {
        browser: { storage: { session: {
            get: async (key: string) => ({ [key]: stored.get(key) }),
            set: async (items: object) => Object.entries(items).forEach(([ key, value ]) => stored.set(key, value)),
            remove: async (key: string) => stored.delete(key),
        } } },
        // Only named in the table of message handlers
        browserAction: {},
        keepass: {},
        page: {},
    });
    const send = (action: string, args?: any[]) => kpxcEvent.onMessage({ action, args }, { tab: { id: 7 } });

    await send('page_set_submitted', [ true, 'u', 'p', 'https://example.com', [] ]);
    expect((await send('page_get_submitted')).password).toBe('p');
    await send('page_clear_submitted');
    expect(stored.size).toBe(0);
});

test('Submitted credentials are dropped after five minutes', async () => {
    const stored = new Map<string, any>();
    const timers: any[] = [];
    let now = 1000;
    const { credentials } = load([ 'background/credentials.js' ], [ 'credentials' ], {
        browser: { storage: { session: {
            get: async (key: string) => stored.has(key) ? { [key]: stored.get(key) } : {},
            set: async (items: object) => Object.entries(items).forEach(([ key, value ]) => stored.set(key, value)),
            remove: async (key: string) => stored.delete(key),
        } } },
        Date: { now: () => now },
        setTimeout: (callback: any, delay: number) => timers.push([ callback, delay ]),
    });
    const tab = { id: 7 };
    const submit = (password: string) => credentials.setSubmittedCredentials(tab, [ true, 'u', password, 'https://example.com', [] ]);

    await submit('first');
    expect(timers[0][1]).toBe(5 * 60 * 1000);
    now += 1000;
    await submit('second');

    // The first timer leaves the later submission alone
    await timers[0][0]();
    expect((await credentials.getSubmittedCredentials(tab)).password).toBe('second');
    await timers[1][0]();
    expect(stored.size).toBe(0);

    // Without the timer, as after the background script was suspended
    await submit('third');
    now += 5 * 60 * 1000 + 1;
    expect(await credentials.getSubmittedCredentials(tab)).toBeUndefined();
    expect(stored.size).toBe(0);
});

//--------------------------------------------------------------------------
// Icons
//--------------------------------------------------------------------------

const loadIcons = (called: boolean, credentials: object[], hide = true) => load(
    [ 'content/icon-handler.js', 'content/totp-field.js' ],
    [ 'kpxcIcons', 'kpxcTOTPIcons' ],
    {
        _called: { retrieveCredentials: called },
        DatabaseState: {},
        Icon: class {
            inputField: any;
            initField(field: any) {
                this.inputField = field;
            }
        },
        kpxc: { credentials, entryHasTotp: (c: any) => c.totp, settings: { hideTOTPIconsWithoutCredentials: hide } },
        kpxcFields: {},
        kpxcUsernameIcons: {},
        kpxcPasswordIcons: {},
        window: { addEventListener: () => {} },
    });

test('TOTP icons are hidden only when credentials without TOTP were found', async () => {
    const display = (...args: [ boolean, object[], boolean? ]) => {
        const icon = { style: { display: '' } };
        loadIcons(...args).kpxcIcons.setTOTPIconVisibility(icon);
        return icon.style.display;
    };

    expect(display(true, [ { totp: '123456' } ])).toBe('block');
    expect(display(true, [ { totp: '' } ])).toBe('none');
    expect(display(true, [])).toBe('none');
    // Not asked for yet, as on a page with nothing but a TOTP field
    expect(display(false, [])).toBe('block');
    expect(display(true, [], false)).toBe('block');
});

test('A TOTP field gets one icon however often it is identified', async () => {
    const { kpxcIcons, kpxcTOTPIcons } = loadIcons(true, []);
    kpxcTOTPIcons.isValid = () => true;

    const field = {};
    kpxcTOTPIcons.icons.push({ inputField: field });
    kpxcIcons.icons.push({ field, iconType: kpxcIcons.iconTypes.TOTP });
    await kpxcIcons.addIcon(field, kpxcIcons.iconTypes.TOTP);
    kpxcTOTPIcons.newIcon(field, 0, true);

    expect(kpxcTOTPIcons.icons).toHaveLength(1);
    expect(kpxcIcons.icons).toHaveLength(1);
});

test('The toolbar icon is updated in every window', async () => {
    const shown: number[] = [];
    const { keepass } = load([ 'common/global.js', 'background/keepass.js' ], [ 'keepass' ], {
        browser: {
            storage: { local: { get: async () => ({ keyRing: {} }) } },
            tabs: { query: async (filter: any) => filter.active && filter.currentWindow === undefined ? [ { id: 1 }, { id: 5 } ] : [] },
        },
        browserAction: { showDefault: (tab: any) => shown.push(tab?.id) },
        page: {},
        tabs: { tabList: new Map([ [ 1, {} ], [ 5, {} ] ]) },
    });
    await keepass.updatePopup();

    expect(shown).toEqual([ 1, 5 ]);
});

//--------------------------------------------------------------------------
// WebSocket
//--------------------------------------------------------------------------

test('Imported settings cannot point the WebSocket connection at KeePassXC', async () => {
    const opened: string[] = [];
    const { keepassClient } = load([ 'common/global.js', 'background/client.js' ], [ 'keepassClient' ], {
        browser: { i18n: { getMessage: (key: string) => key } },
        page: { settings: { webSocketPort: 7580 } },
        keepass: {},
        logError: () => {},
        WebSocket: class {
            constructor(url: string) {
                opened.push(url);
            }

            addEventListener() {}
        },
    });
    keepassClient.connectToWebSocket();

    expect(opened).toEqual([ 'ws://localhost:7581' ]);
});

test('Stored settings cannot select the WebSocket connection', async () => {
    const stored: any = { settings: { connectionMethod: 'websocket', webSocketPort: 7580 } };
    const { page } = load([ 'common/global.js', 'background/page.js' ], [ 'page' ], {
        browser: { storage: { local: { get: async () => structuredClone(stored), set: async (items: object) => Object.assign(stored, items) } } },
        chrome: { storage: {} },
        logError: () => {},
        debugLogMessage: () => {},
    });

    expect((await page.initSettings()).connectionMethod).toBe('nativemessaging');
    expect(stored.settings.connectionMethod).toBe('nativemessaging');
});

//--------------------------------------------------------------------------
// Passkeys
//--------------------------------------------------------------------------

for (const passkeys of [ false, true ]) {
    test(`Passkeys script is ${passkeys ? '' : 'not '}injected when the application ${passkeys ? 'supports' : 'lacks'} passkeys`, async () => {
        const injected: string[] = [];
        const replies: Record<string, any> = {
            load_settings: { passkeys: true },
            is_site_ignored: false,
            get_features_list: { passkeys },
        };
        load([ 'content/passkeys-inject.js' ], [], {
            window: { self: { location: { href: 'https://example.com/' } } },
            kpxcPasskeysUtils: {},
            chrome: { runtime: {
                getURL: (file: string) => file,
                sendMessage: async ({ action }: { action: string }) => replies[action],
            } },
            document: {
                documentElement: {
                    ownerDocument: { contentType: 'text/html' },
                    appendChild: (element: any) => injected.push(element.src),
                },
                createElement: () => ({ remove: () => {} }),
                addEventListener: () => {},
            },
        });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(injected).toEqual(passkeys ? [ 'content/passkeys.js' ] : []);
    });
}

//--------------------------------------------------------------------------
// In-field icons
//--------------------------------------------------------------------------

// Firefox reports the URL of a large background image to the page, even from a closed shadow root
test('Firefox icons in page content are not background images', async () => {
    for (const file of [ 'banner', 'notification', 'pwgen', 'totp', 'username' ]) {
        const css = source(`css/${file}.css`);
        expect(css).toMatch(/border-image: url\('moz-extension:/);
        expect(css).not.toMatch(/^ *background.*moz-extension:/m);
    }
    expect(source('css/cipher-icons.css')).not.toMatch(/^ *background.*(url|var)\(/m);
});

test('In-field icons take the chosen color without exposing the extension URL', async ({ page }) => {
    const extension = 'http://extension-uuid.test';
    await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== extension) {
            return route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html><head><script>
                window.paints = [];
                new PerformanceObserver(list => list.getEntries().forEach(entry => paints.push(entry.url)))
                    .observe({ type: 'largest-contentful-paint', buffered: true });
            </script></head><body></body></html>` });
        }

        const contentType = url.pathname.endsWith('.css') ? 'text/css' : 'image/svg+xml';
        return route.fulfill({ contentType, body: source(url.pathname.slice(1)) });
    });
    await page.goto('http://site.test/');

    await page.addScriptTag({ content: `
        const DatabaseState = { DISCONNECTED: 0 };
        const ICON_COLORS = [ 'pink', 'blue', 'monochrome', 'colored' ];
        const logError = console.error;
        const sendMessage = async () => ({ iconColor: 'blue' });
        const listeners = [];
        const browser = { runtime: {
            getURL: (file) => '${extension}/' + file,
            onMessage: { addListener: (callback) => listeners.push(callback) },
        } };
        const kpxcUI = { isRTL: () => false, observeWrapper: () => {} };
        const createStylesheet = (file) => {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = browser.runtime.getURL(file);
            return link;
        };
    ` });
    await page.addScriptTag({ content: `const Pixels = (value) => value + 'px';` });
    await page.addScriptTag({ content: source('content/icon.js') });
    await page.addScriptTag({ content: source('content/cipher-icons.js') });
    await page.addScriptTag({ content: `
        const icon = new Icon(document.body);
        icon.icon = document.createElement('div');
        icon.icon.className = 'kpxc kpxc-username-icon unlock';
        icon.icon.style.width = icon.icon.style.height = '24px';
        icon.createWrapper('css/username.css');
    ` });

    const image = () => page.evaluate('getComputedStyle(icon.icon).borderImageSource');
    await expect.poll(image).toContain('/icons/field/blue/unlock.svg');

    await page.evaluate(`listeners.forEach(f => f({ action: 'cipher_icon_color', color: 'pink' }))`);
    await expect.poll(image).toContain('/icons/field/pink/unlock.svg');

    // What any script on the page can read. The harness's own script tags
    // contain the fake address, so they are left out.
    const visible = await page.evaluate(() => {
        const elements = [ ...document.querySelectorAll('html, head, body, body *') ]
            .filter(element => element.tagName !== 'SCRIPT');
        const attributes = elements.map(element => [ ...element.attributes ].map(a => a.value).join(' '));
        const sheets = [ ...document.styleSheets ].flatMap(sheet => [ ...sheet.cssRules ].map(rule => rule.cssText));
        const styles = elements.flatMap((element) => {
            const style = getComputedStyle(element);
            return [ ...style ].map(name => style.getPropertyValue(name));
        });
        return [ ...attributes, ...sheets, ...styles ].join('\n');
    });
    expect(visible).not.toContain('extension-uuid');

    // Largest Contentful Paint reports image URLs, whatever tree they are in
    await page.waitForTimeout(500);
    expect(await page.evaluate('paints.join()')).not.toContain('extension-uuid');

    // Removed icons are forgotten
    await page.evaluate('icon.removeIcon()');
    expect(await page.evaluate('cipherIcons.icons.size')).toBe(0);
});

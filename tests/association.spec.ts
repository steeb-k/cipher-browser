import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.join(__dirname, '..', 'cipher-bridge');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// The background script with the given runtime and navigator, and what an association sends to the application
const loadKeepass = (runtime: object, navigator: object, reply: () => object | undefined = () => undefined) => {
    const sent: any[] = [];
    const context: any = vm.createContext({
        navigator,
        browser: { runtime, storage: { local: { get: async () => ({ keyRing: {} }), set: async () => {} } } },
        nacl: {
            util: { encodeBase64: () => 'key' },
            box: { keyPair: () => ({ publicKey: new Uint8Array(32) }) },
        },
        keepassClient: {
            getNonce: () => 'nonce',
            sendMessage: async (_action: string, _tab: object, data: object) => {
                sent.push({ ...data });
                return reply();
            },
        },
        logError: () => {},
    });
    vm.runInContext(source('background/keepass.js'), context);
    const run = (code: string) => vm.runInContext(code, context);
    run(`
        keepass.getDatabaseHash = async () => {};
        keepass.clearErrorMessage = keepass.handleError = () => {};
        keepass.isDatabaseClosed = false;
        keepass.isKeePassXCAvailable = true;
        const kpErrors = {};
        const AssociatedAction = {};
        keepass.keyPair = { publicKey: null };
    `);

    return { run, sent };
};

const chromium = (...brands: string[]) =>
    ({ userAgentData: { brands: brands.map(brand => ({ brand, version: '1' })) } });

const BROWSERS: [string, object, object, string | undefined][] = [
    [ 'Firefox', { getBrowserInfo: async () => ({ name: 'Firefox' }) }, {}, 'Firefox' ],
    [ 'LibreWolf', { getBrowserInfo: async () => ({ name: 'LibreWolf' }) }, {}, 'LibreWolf' ],
    [ 'Chrome', {}, chromium('Not.A/Brand', 'Chromium', 'Google Chrome'), 'Chrome' ],
    [ 'Chromium', {}, chromium('Chromium', 'Not_A Brand'), 'Chromium' ],
    [ 'Edge', {}, chromium('Chromium', 'Microsoft Edge', 'Not A;Brand'), 'Edge' ],
    [ 'Brave', {}, chromium('Not)A;Brand', 'Brave', 'Chromium'), 'Brave' ],
    [ 'one that does not say', {}, { userAgent: 'Mozilla/5.0 Chrome/140.0' }, undefined ],
    [ 'one with brands of no browser', {}, chromium('Not.A/Brand'), undefined ],
    [ 'one that refuses', { getBrowserInfo: async () => Promise.reject(new Error('no')) }, {}, undefined ],
];

for (const [ what, runtime, navigator, name ] of BROWSERS) {
    test(`an association names ${what}`, async () => {
        const { run, sent } = loadKeepass(runtime, navigator);
        await run('keepass.associate({ id: 1 })');
        expect(sent).toHaveLength(1);
        expect(sent[0].idKey).toBe('key');
        expect(sent[0].browserName).toBe(name);
        expect('browserName' in sent[0]).toBe(name !== undefined);
    });
}

test('a key is kept under the database that was asked about', async () => {
    const { run } = loadKeepass({}, {}, () => {
        // Another one was unlocked while the user was reading the question
        run('keepass.databaseHash = "other"');
        return { id: 'new', hash: 'asked' };
    });
    // Loading the script reads the stored keys
    await new Promise(resolve => setTimeout(resolve));
    run(`
        const page = { clearAllLogins: () => {} };
        const browserAction = { showDefault: () => {} };
        keepass.updateDatabaseHashToContent = () => {};
        keepass.databaseHash = 'asked';
        keepass.keyRing = { other: { id: 'old', key: 'theirs' } };
    `);
    await run('keepass.associate({ id: 1 })');
    const ring = run('keepass.keyRing');
    expect([ ring.asked.id, ring.asked.key ]).toEqual([ 'new', 'key' ]);
    expect([ ring.other.id, ring.other.key ]).toEqual([ 'old', 'theirs' ]);
});

test('two clicks on connect ask once', async () => {
    const { run, sent } = loadKeepass({}, {});
    await run('Promise.all([ keepass.associate({ id: 1 }), keepass.associate({ id: 1 }) ])');
    expect(sent).toHaveLength(1);

    // Once answered, it can be asked again
    await run('keepass.associate({ id: 1 })');
    expect(sent).toHaveLength(2);
});

// Cipher's refusal, and a connection that was lost before the answer
for (const [ what, errorCode, again ] of [
    [ 'access that was taken away', '8', true ],
    [ 'no answer', 5, false ],
] as [string, string | number, boolean][]) {
    test(`after ${what}, ${again ? 'one can connect again' : 'the pairing stays'}`, async () => {
        const { run, sent } = loadKeepass({}, {});
        await new Promise(resolve => setTimeout(resolve));
        run(`
            kpErrors.ASSOCIATION_FAILED = 8;
            kpErrors.ENCRYPTION_KEY_UNRECOGNIZED = 10;
            const tabs = { getTabFromId: () => undefined };
            keepass.serverPublicKey = 'key';
            keepass.databaseHash = 'hash';
            keepass.getDatabaseHash = async () => 'hash';
            keepass.keyRing = { hash: { id: 'one', key: 'key' } };
            keepass.associated = { value: true, hash: 'hash' };
            keepassClient.sendMessage = ((send) => async (...args) => {
                args[7]?.(${JSON.stringify(errorCode)});
                return send(...args);
            })(keepassClient.sendMessage);
        `);
        expect(await run('keepass.checkAssociation({ id: 1 })')).toBe(false);
        expect(run('keepass.isEncryptionKeyUnrecognized')).toBe(again);
        expect(Object.keys(run('keepass.keyRing'))).toEqual([ 'hash' ]);

        await run('keepass.associate({ id: 1 })');
        expect(sent.map(data => data.action)).toEqual(again ? [ 'test-associate', 'associate' ] : [ 'test-associate' ]);
    });
}

test('the part of a name that only tells pairings apart is not shown', () => {
    const context: any = vm.createContext({ navigator: {}, browser: {} });
    vm.runInContext(source('common/global.js'), context);
    const shown = (id: unknown) => {
        context.id = id;
        return vm.runInContext('shownKeyName(id)', context);
    };

    expect(shown('Firefox on laptop, 2026-12-29\u2063 #1a2b3c')).toBe('Firefox on laptop, 2026-12-29');
    expect(shown('Laptop #1a2b3c')).toBe('Laptop #1a2b3c');
    expect(shown(null)).toBeNull();
});

for (const [ what, reason, told ] of [
    [ 'for now', 'too-many-requests', true ],
    [ 'by the user', undefined, false ],
] as [string, string | undefined, boolean][]) {
    test(`a connection refused ${what} is ${told ? 'said to be only for now' : 'a plain failure'}`, async () => {
        const { run } = loadKeepass({}, {});
        await new Promise(resolve => setTimeout(resolve));
        run(`
            kpErrors.ASSOCIATION_FAILED = 8;
            kpErrors.ACTION_CANCELLED_OR_DENIED = 6;
            AssociatedAction.NOT_ASSOCIATED = 0;
            AssociatedAction.REFUSED_FOR_NOW = 4;
            const tr = key => key;
            const errors = [];
            keepass.handleError = (tab, code, message) => errors.push([ code, message ]);
            keepassClient.sendMessage = async (...args) => {
                args[7]('6', ${JSON.stringify(reason) ?? 'undefined'});
            };
        `);
        expect(await run('keepass.associate({ id: 1 })')).toBe(told ? 4 : 0);
        expect(run('JSON.stringify(errors.at(-1))')).toBe(JSON.stringify(told
            ? [ 6, 'errorMessageTooManyRequests' ]
            : [ 8, null ]));
    });
}

test('the reason of an error reply is passed on', () => {
    const context: any = vm.createContext({ keepass: { handleError: () => {} }, logError: () => {}, tr: (key: string) => key });
    vm.runInContext(source('background/client.js'), context);
    const heard = vm.runInContext(`
        const heard = [];
        keepassClient.handleResponse({ action: 'associate', error: 'no', errorCode: '6', reason: 'too-many-requests' },
            'nonce', undefined, (...args) => heard.push(...args));
        JSON.stringify(heard);
    `, context);
    expect(JSON.parse(heard)).toEqual([ '6', 'too-many-requests' ]);
});

// The popup and the settings page with their own scripts, and a background script that answers as told
const openPage = async (page: Page, html: string, scripts: string[], answer: number) => {
    const messages = JSON.parse(source('_locales/en/messages.json'));
    await page.setContent(source(html).replace(/<script[\s\S]*?<\/script>|<link[^>]*>/g, ''));
    await page.addStyleTag({ content: source('bootstrap/bootstrap.min.css') });
    await page.evaluate(({ messages, answer }) => {
        const w = window as any;
        w.closed_ = 0;
        w.answer = answer;
        w.appStatus = { keePassXCAvailable: true, configured: false };
        w.close = () => w.closed_++;
        w.browser = {
            i18n: { getMessage: (key: string) => messages[key]?.message ?? '' },
            runtime: {
                sendMessage: async ({ action }: { action: string }) => {
                    if (action === 'associate') {
                        return w.answer;
                    }

                    if (action === 'load_keyring') {
                        return { new: { id: 'Firefox', key: 'secret key' } };
                    }

                    return [ 'get_status', 'reconnect' ].includes(action) ? w.appStatus : 'light';
                },
            },
        };
    }, { messages, answer });
    for (const script of scripts) {
        await page.addScriptTag({ content: source(script) });
    }
};

const REFUSED = 'Cipher is not taking new connection requests right now. Try again later.';

for (const [ what, answer, told ] of [ [ 'refused for now', 4, true ], [ 'not connected', 0, false ] ] as const) {
    test(`the popup, ${what}, ${told ? 'stays and says so' : 'closes'}`, async ({ page }) => {
        await openPage(page, 'popups/popup.html',
            [ 'common/global.js', 'popups/popup_functions.js', 'popups/popup.js', 'common/translate.js' ], answer);
        await expect(page.getByText(REFUSED)).toBeHidden();
        await page.locator('#connect-button').click();
        if (told) {
            await expect(page.getByRole('alert').filter({ hasText: REFUSED })).toBeVisible();
        } else {
            await expect.poll(() => page.evaluate(() => (window as any).closed_)).toBe(1);
            await expect(page.getByText(REFUSED)).toBeHidden();
        }

        expect(await page.evaluate(() => (window as any).closed_)).toBe(told ? 0 : 1);
    });
}

test('the popup can be used again after a refusal', async ({ page }) => {
    await openPage(page, 'popups/popup.html',
        [ 'common/global.js', 'popups/popup_functions.js', 'popups/popup.js', 'common/translate.js' ], 4);
    const refused = page.getByText(REFUSED);
    await page.locator('#connect-button').click();
    await expect(refused).toBeVisible();
    // Still refused
    await page.locator('#connect-button').click();
    await expect(refused).toBeVisible();
    // Cipher asks again, and is told yes
    await page.evaluate(() => void ((window as any).answer = 2));
    await page.locator('#connect-button').click();
    await expect.poll(() => page.evaluate(() => (window as any).closed_)).toBe(1);
    await expect(refused).toBeHidden();

    // After access was removed the other button does the same, and a new status takes the message away
    await page.evaluate(() => {
        const w = window as any;
        w.answer = 4;
        w.appStatus = { keePassXCAvailable: true, configured: true, associated: false, error: 'No' };
        w.statusResponse(w.appStatus);
    });
    await page.locator('#reconnect-button').click();
    await expect(refused).toBeVisible();
    await page.evaluate(() => (window as any).statusResponse({ keePassXCAvailable: true, databaseClosed: true, error: 'No' }));
    await expect(refused).toBeHidden();
});

test('the settings page says that a connection is refused for now', async ({ page }) => {
    await openPage(page, 'options/options.html', [ 'common/global.js', 'common/global_ui.js',
        'bootstrap/bootstrap.min.js', 'options/options.js', 'common/translate.js' ], 4);
    await page.evaluate(`
        options.keyRing = {};
        options.initConnectedDatabases();
        $('#tab-connected-databases').classList.remove('d-none');
        // This page has no localStorage, which the settings page takes for a failed start
        $('#main-content').show();
    `);
    const refused = page.getByRole('alert').filter({ hasText: REFUSED });
    const button = page.locator('#connect-button');
    await expect(page.getByText(REFUSED)).toBeHidden();
    await button.click();
    await expect(refused).toBeVisible();

    // An ordinary no, and a yes, take it away
    await page.evaluate('answer = 0');
    await button.click();
    await expect(page.getByText(REFUSED)).toBeHidden();
    await page.evaluate('answer = 4');
    await button.click();
    await expect(refused).toBeVisible();
    await page.evaluate('answer = 2');
    await button.click();
    await expect(page.getByText(REFUSED)).toBeHidden();
    await expect(page.locator('#tr-cd-new')).toBeVisible();
});

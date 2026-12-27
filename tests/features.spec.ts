import { test, expect } from '@playwright/test';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.join(__dirname, '..', 'keepassxc-browser');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const load = (files: string[], names: string[], globals: Record<string, any>) => {
    const context: any = vm.createContext({ console, URL, setTimeout, clearTimeout, atob, btoa, ...globals });
    context.self ??= context;
    for (const file of files) {
        vm.runInContext(source(file), context, { filename: file });
    }

    return vm.runInContext(`({ ${names.join(', ')} })`, context);
};

//--------------------------------------------------------------------------
// Connection
//--------------------------------------------------------------------------

// The background scripts, talking to a stand-in for cipher-proxy and the application behind it
const loadBackground = () => {
    const app = { running: true, silent: false, ports: 0, requests: [] as string[], refused: 0 };
    const opened: string[] = [];
    const clock = { now: 1000 };
    const errors: Record<string, any> = {};
    let server: any;
    let reply: (request: any) => object;

    const connectNative = () => {
        const listeners: { message?: any, disconnect?: any } = {};
        // The proxy belongs to the run of the application that was up when it started
        const run = app.running ? app.ports + 1 : 0;
        app.ports++;
        let gone = false;

        return {
            listeners,
            onMessage: { addListener: (callback: any) => listeners.message = callback },
            onDisconnect: { addListener: (callback: any) => listeners.disconnect = callback },
            disconnect: () => gone = true,
            postMessage: (request: any) => {
                setTimeout(() => {
                    if (gone) {
                        return;
                    }

                    // Like cipher-proxy, notice that the application is gone only when sending to it
                    if (!run || !app.running || run <= restartedAfter) {
                        gone = true;
                        listeners.disconnect();
                        return;
                    }

                    app.requests.push(request.action);
                    if (app.silent) {
                        return;
                    }

                    listeners.message(reply(request));
                });
            },
        };
    };
    let restartedAfter = 0;

    const context = load(
        [ 'background/nacl.min.js', 'background/nacl-util.min.js', 'common/global.js', 'background/client.js',
            'background/keepass.js', 'background/event.js' ],
        [ 'keepass', 'keepassClient', 'kpxcEvent', 'messageBuffer', 'nacl' ],
        {
            crypto: webcrypto,
            Date: { now: () => clock.now },
            setInterval: () => {
                throw new Error('Nothing should poll');
            },
            WebSocket: class {
                constructor(url: string) {
                    opened.push(url);
                }
            },
            browser: {
                i18n: { getMessage: (key: string) => key },
                runtime: { connectNative, lastError: null },
                storage: { local: { get: async () => ({ keyRing: { abc: { id: 'Browser', key: 'key' } } }), set: async () => {} } },
                tabs: { query: async () => [], sendMessage: async () => {} },
            },
            browserAction: { showDefault: () => {} },
            navigator: { locks: { request: async (_name: string, callback: any) => callback() } },
            page: { settings: {}, clearAllLogins: () => {} },
            // Only named in the table of message handlers
            credentials: {},
            httpAuth: {},
            tabs: {
                tabList: new Map(),
                getTabFromId: () => errors,
                updateTabValues: (_id: number, values: any) => Object.assign(errors, values),
            },
            logError: () => {},
            debugLogMessage: () => {},
        });
    const { keepass, keepassClient, nacl } = context;

    server = nacl.box.keyPair();
    let clientKey: any;
    reply = (request: any) => {
        const nonce = keepassClient.incrementedNonce(request.nonce);
        if (request.action === 'change-public-keys') {
            clientKey = nacl.util.decodeBase64(request.publicKey);
            return { action: request.action, success: 'true', version: '2.7.0', nonce,
                publicKey: nacl.util.encodeBase64(server.publicKey) };
        }

        if (!nacl.box.open(nacl.util.decodeBase64(request.message), nacl.util.decodeBase64(request.nonce), clientKey,
            server.secretKey)) {
            app.refused++;
            return { action: request.action, errorCode: 4, error: 'Cannot decrypt message' };
        }

        const text = nacl.util.decodeUTF8(JSON.stringify({ success: 'true', version: '2.7.0', nonce, hash: 'abc' }));
        const message = nacl.box(text, nacl.util.decodeBase64(nonce), clientKey, server.secretKey);
        return { action: request.action, message: nacl.util.encodeBase64(message), nonce };
    };

    const restart = () => {
        restartedAfter = app.ports;
        server = nacl.box.keyPair();
    };

    return { ...context, app, opened, clock, errors, restart };
};

const tab = { id: 1 };

test('The connection is native messaging only, and no WebSocket is opened', async () => {
    const { keepass, app, opened, restart } = loadBackground();

    expect(await keepass.reconnect()).toBe(true);
    restart();
    expect(await keepass.testAssociation(tab)).toBe(true);
    app.running = false;
    expect(await keepass.testAssociation(tab)).toBe(false);
    await keepass.reconnect();

    expect(app.ports).toBeGreaterThan(1);
    expect(opened).toEqual([]);
});

test('No script of the extension mentions a WebSocket', async () => {
    const scripts = fs.readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.js') && !file.endsWith('.min.js') && !file.startsWith('tests'));
    expect(scripts.length).toBeGreaterThan(20);
    for (const file of scripts) {
        expect(source(file), file).not.toMatch(/new WebSocket|ws:\/\//);
    }
});

test('The first request after Cipher restarts succeeds', async () => {
    const { keepass, app, errors, restart } = loadBackground();
    await keepass.reconnect();
    restart();
    const ports = app.ports;

    expect(await keepass.testAssociation(tab)).toBe(true);
    expect(app.ports).toBe(ports + 1);
    expect(errors.errorMessage).toBeUndefined();
});

test('Reconnecting backs off while Cipher is not running, except for the popup', async () => {
    const { keepass, app, clock } = loadBackground();
    app.running = false;
    expect(await keepass.reconnect()).toBe(false);
    expect(app.ports).toBe(1);

    // Held back, then allowed with a growing delay
    expect(await keepass.testAssociation(tab)).toBe(false);
    expect(app.ports).toBe(1);
    for (const delay of [ 1000, 2000, 4000, 8000, 16000, 30000, 30000 ]) {
        const ports = app.ports;
        clock.now += delay - 1;
        await keepass.testAssociation(tab);
        expect(app.ports).toBe(ports);
        clock.now += 1;
        await keepass.testAssociation(tab);
        expect(app.ports).toBe(ports + 1);
    }

    // Cipher starts, and the popup is opened before the delay has passed
    app.running = true;
    expect(await keepass.autoReconnect(tab)).toBe(false);
    expect(await keepass.autoReconnect(tab, true)).toBe(true);
    expect(keepass.reconnectDelay).toBe(0);
});

test('Opening the popup connects to a Cipher started after the browser', async () => {
    const { keepass, kpxcEvent, app } = loadBackground();
    app.running = false;
    await keepass.reconnect();
    app.running = true;

    // kpxcEvent.onGetStatus reads these from the settings
    const status = await kpxcEvent.onGetStatus(tab, []);
    expect(status).toMatchObject({ keePassXCAvailable: true, databaseClosed: false, associated: true });
    expect(status.error).toBeUndefined();
});

test('Requests arriving together share one new connection', async () => {
    const { keepass, app, restart } = loadBackground();
    await keepass.reconnect();
    restart();
    const ports = app.ports;

    const results = await Promise.all([ 1, 2, 3 ].map(id => keepass.testAssociation({ id })));
    expect(results).toEqual([ true, true, true ]);
    expect(app.ports).toBe(ports + 1);
});

test('A port with a request waiting on it is not replaced', async () => {
    const { keepass, keepassClient, app } = loadBackground();
    await keepass.reconnect();
    const port = keepassClient.nativePort;
    port.postMessage = () => {};
    keepass.isConnected = false;

    keepassClient.sendNativeMessage({ action: 'associate', nonce: keepassClient.getNonce() });
    await new Promise(resolve => setTimeout(resolve));
    expect(await keepass.autoReconnect(tab, true)).toBe(false);
    keepass.isAssociating = true;
    expect(await keepass.autoReconnect(tab, true)).toBe(false);
    expect(app.ports).toBe(1);
});

test('Requests made while connecting wait for the new keys', async () => {
    const { keepass, app, restart } = loadBackground();
    await keepass.reconnect();
    for (let i = 0; i < 3; i++) {
        restart();
        const results = await Promise.all([
            keepass.testAssociation(tab),
            keepass.reconnect(tab),
            keepass.getDatabaseHash(tab),
            new Promise(resolve => setTimeout(resolve)).then(() => keepass.getDatabaseHash(tab)),
        ]);
        expect(results[1]).toBe(true);
        expect(results[3]).toBe('abc');
    }

    expect(app.refused).toBe(0);
});

test('Late events of a replaced port are ignored', async () => {
    const { keepass, keepassClient, messageBuffer } = loadBackground();
    const listeners: any[] = [];
    const connect = keepassClient.nativeConnect;
    keepassClient.nativeConnect = () => {
        const port = connect();
        listeners.push(port.listeners);
        return port;
    };
    await keepass.reconnect();
    await keepass.reconnect();

    listeners[0].disconnect();
    expect(keepass.isConnected).toBe(true);
    expect(keepassClient.nativePort).not.toBeNull();

    // An error is matched by its action alone
    keepassClient.nativePort.postMessage = () => {};
    keepassClient.sendNativeMessage({ action: 'get-logins', nonce: keepassClient.getNonce() });
    await new Promise(resolve => setTimeout(resolve));
    listeners[0].message({ action: 'get-logins', errorCode: 6 });
    await new Promise(resolve => setTimeout(resolve));
    expect(messageBuffer.buffer).toHaveLength(1);
});

test('A request is completed when its connection goes away before it is sent', async () => {
    for (const replaced of [ false, true ]) {
        const { keepass, keepassClient, messageBuffer } = loadBackground();
        await keepass.reconnect();
        const request = keepassClient.sendNativeMessage({ action: 'get-logins', nonce: keepassClient.getNonce() });
        keepassClient.nativePort = replaced ? { postMessage: () => {} } : null;

        expect((await request).errorCode).toBe(5);
        expect(messageBuffer.buffer).toHaveLength(0);
    }
});

test('A connection without a key exchange does not prevent the next attempt', async () => {
    const { keepass, keepassClient, app, errors, clock } = loadBackground();
    app.silent = true;
    expect(await keepass.reconnect(tab, 20)).toBe(false);
    expect(keepassClient.nativePort).toBeNull();
    expect(keepass.isConnected).toBe(false);
    expect(errors.errorMessage).toBe('errorMessageTimeout');

    app.silent = false;
    clock.now += 1000;
    expect(await keepass.testAssociation(tab)).toBe(true);
});

test('Checking the connection notices a restarted Cipher, but does not disturb a pairing', async () => {
    const { keepass, app, clock, restart } = loadBackground();
    await keepass.reconnect();
    restart();
    expect(await keepass.checkConnection(tab)).toBe(true);
    expect(keepass.isAssociated()).toBe(true);

    app.running = false;
    expect(await keepass.checkConnection(tab)).toBe(false);
    app.running = true;
    clock.now += 1;
    expect(await keepass.checkConnection(tab)).toBe(true);

    keepass.isAssociating = true;
    const { length } = app.requests;
    expect(await keepass.checkConnection(tab)).toBe(true);
    expect(app.requests).toHaveLength(length);
});

test('Requests made by the user are not held back by the delay', async () => {
    const calls: Record<string, any[]> = {
        generatePassword: [], getDatabaseGroups: [], createNewGroup: [ [ 'a' ] ],
        updateCredentials: [ [ null, 'u', 'p', 'https://example.com' ] ], getTotp: [ [ 'id', '1' ] ],
    };
    for (const [ name, args ] of Object.entries(calls)) {
        const { keepass, app } = loadBackground();
        await keepass.reconnect();
        keepass.isConnected = false;
        keepass.reconnectNotBefore = Infinity;
        const { length } = app.requests;

        await keepass[name](tab, ...args);
        expect(app.requests.slice(length), name).toContain('change-public-keys');
    }
});

test('A message sent while the extension is starting is answered', async () => {
    const listeners: any[] = [];
    const order: string[] = [];
    const step = (name: string) => async () => {
        await new Promise(resolve => setTimeout(resolve));
        order.push(name);
    };
    const event = { addListener: () => {} };
    load([ 'background/init.js' ], [], {
        tr: (key: string) => key,
        logError: (error: string) => order.push(error),
        browser: {
            runtime: { onMessage: { addListener: (listener: any) => listeners.push(listener) }, onInstalled: event },
            webNavigation: { onCommitted: event },
            commands: { onCommand: event },
            contextMenus: { onClicked: event, removeAll: async () => {}, create: async () => {} },
        },
        kpxcEvent: { onMessage: async (request: any) => order.push(request.action) && 'answer' },
        keepass: { migrateKeyRing: step('keyring'), reconnect: () => {
            order.push('connecting');
            return new Promise(() => {});
        } },
        page: { initBrowser: step('browser'), initSettings: step('settings'), removeStaleStorage: step('storage'),
            initSitePreferences: step('sites') },
        tabs: { initOpenedTabs: step('tabs'), initListeners: step('listeners') },
        credentials: { restoreTimers: step('timers') },
        httpAuth: { init: step('auth') },
    });

    // Without this, a popup that starts the service worker gets no reply
    expect(listeners).toHaveLength(1);
    expect(await listeners[0]({ action: 'get_status' }, {})).toBe('answer');
    expect(order.slice(-2)).toEqual([ 'connecting', 'get_status' ]);
});

//--------------------------------------------------------------------------
// Old settings
//--------------------------------------------------------------------------

const removed = [ 'autoReconnect', 'checkUpdateKeePassXC', 'connectionMethod', 'useMonochromeToolbarIcon', 'webSocketPort' ];

// What earlier versions stored or exported
const oldSettings = {
    '0.9.4': { autoReconnect: true, checkUpdateKeePassXC: 3, connectionMethod: 'websocket',
        useMonochromeToolbarIcon: true, webSocketPort: 7580 },
    '0.9.5': { autoReconnect: false, connectionMethod: 'websocket', useMonochromeToolbarIcon: true,
        webSocketPort: 7581 },
    '0.9.6': { autoReconnect: false, connectionMethod: 'nativemessaging', useMonochromeToolbarIcon: false,
        webSocketPort: 7581 },
};

for (const [ version, old ] of Object.entries(oldSettings)) {
    for (const managed of [ false, true ]) {
        test(`${managed ? 'Managed' : 'Stored'} settings of ${version} load without the removed options`, async () => {
            const settings = { ...old, autoCompleteUsernames: false, iconColor: 'blue' };
            const stored: Record<string, any> = {
                settings: managed ? {} : structuredClone(settings),
                latestKeePassXC: { version: '2.7.9', lastChecked: 1 },
                keyRing: { abc: {} },
            };
            const { page } = load([ 'common/global.js', 'background/page.js' ], [ 'page' ], {
                browser: { storage: {
                    local: {
                        get: async () => ({ settings: structuredClone(stored.settings) }),
                        set: async (items: object) => Object.assign(stored, items),
                        remove: async (keys: string[]) => keys.forEach(key => delete stored[key]),
                    },
                } },
                chrome: { storage: { managed: { get: async () => managed ? { settings: structuredClone(settings) } : {} } } },
                logError: () => {},
                debugLogMessage: () => {},
            });

            const loaded = await page.initSettings();
            await page.removeStaleStorage();

            expect(loaded).toMatchObject({ autoCompleteUsernames: false, iconColor: 'blue' });
            for (const key of removed) {
                expect(loaded).not.toHaveProperty(key);
                expect(stored.settings).not.toHaveProperty(key);
            }
            expect(Object.keys(stored).sort()).toEqual([ 'keyRing', 'settings' ]);
        });
    }
}

test('The old monochrome option does not override the color chosen in Cipher', async () => {
    const icon = async (settings: object) => load([ 'common/global.js', 'background/browserAction.js' ], [ 'browserAction' ], {
        browser: {},
        page: { isFirefox: true, settings },
        retrieveColorScheme: async () => 'dark',
    }).browserAction.generateIconName('locked');

    expect(await icon({ iconColor: 'blue', useMonochromeToolbarIcon: true })).toBe('/icons/toolbar/blue/icon_locked.svg');
    expect(await icon({ iconColor: 'monochrome', colorTheme: 'system' })).toBe('/icons/toolbar/dark/icon_locked.svg');
    expect(await icon({ iconColor: 'monochrome', colorTheme: 'light' })).toBe('/icons/toolbar/light/icon_locked.svg');
});

//--------------------------------------------------------------------------
// Manifests and strings
//--------------------------------------------------------------------------

const manifests = [ 'manifest.json', '../dist/manifest_firefox.json', '../dist/manifest_chromium.json' ];

test('Manifests offer no Auto-Type and ask for no cookies', async () => {
    for (const file of manifests) {
        const manifest = JSON.parse(source(file));
        expect(manifest.permissions, file).not.toContain('cookies');
        expect(manifest.commands, file).not.toHaveProperty('request_autotype');
    }
});

test('Every message the extension asks for exists', async () => {
    const messages = JSON.parse(source('_locales/en/messages.json'));
    const files = fs.readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
        .filter(file => /\.(js|html|json)$/.test(file) && !/\.min\.js$|^_locales|^tests/.test(file));
    const used = [ ...files, ...manifests ].flatMap(file => [ ...source(file).matchAll(
        /\btr\('(\w+)'|data-i18n="(?:\[\w+\])?(\w+)"|__MSG_(\w+?)__/g) ].map(m => m[1] ?? m[2] ?? m[3]));

    expect(used.length).toBeGreaterThan(100);
    // Upstream names one tooltip that it never added
    expect(used.filter(key => !(key in messages))).toEqual([ 'optionsCredentialSortSelection' ]);
});

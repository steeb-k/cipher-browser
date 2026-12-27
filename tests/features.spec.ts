import { test, expect } from '@playwright/test';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.join(__dirname, '..', 'cipher-bridge');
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
    const app = { running: true, silent: false, locked: false, ports: 0, requests: [] as string[], refused: 0, delay: 0,
        unlockRequests: 0, logged: [] as string[], told: [] as any[], cleared: 0 };
    const opened: string[] = [];
    const clock = { now: 1000 };
    const errors: Record<string, any> = {};
    // The deferred attempt runs on the test's clock, everything else on the real one
    const timers = new Set<{ run: () => Promise<void>, at: number }>();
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
                    app.unlockRequests += request.triggerUnlock ? 1 : 0;
                    if (app.silent) {
                        return;
                    }

                    listeners.message(reply(request));
                }, app.delay);
            },
        };
    };
    let restartedAfter = 0;

    const context = load(
        [ 'background/nacl.min.js', 'background/nacl-util.min.js', 'common/global.js', 'background/client.js',
            'background/keepass.js', 'background/event.js' ],
        [ 'keepass', 'keepassClient', 'kpxcEvent', 'messageBuffer', 'nacl' ],
        {
            console: { log: (line: string) => app.logged.push(line), debug: () => {} },
            crypto: webcrypto,
            Date: { now: () => clock.now },
            setTimeout: (run: any, ms: number) => {
                if (run.name !== 'deferredPageAttempt') {
                    return setTimeout(run, ms);
                }

                const timer = { run, at: clock.now + ms };
                timers.add(timer);
                return timer;
            },
            clearTimeout: (timer: any) => timers.delete(timer) || clearTimeout(timer),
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
                tabs: {
                    query: async (query: any) => query.currentWindow === false ? [] : [ { id: 1 } ],
                    sendMessage: async (_id: number, message: any) => app.told.push(message),
                },
            },
            browserAction: { showDefault: () => {} },
            navigator: { locks: { request: async (_name: string, callback: any) => callback() } },
            page: { settings: {}, clearAllLogins: () => app.cleared++ },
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

        if (app.locked) {
            return { action: request.action, errorCode: 1, error: 'Database not opened' };
        }

        const text = nacl.util.decodeUTF8(JSON.stringify({ success: 'true', version: '2.7.0', nonce, hash: 'abc' }));
        const message = nacl.box(text, nacl.util.decodeBase64(nonce), clientKey, server.secretKey);
        return { action: request.action, message: nacl.util.encodeBase64(message), nonce };
    };

    const restart = () => {
        restartedAfter = app.ports;
        server = nacl.box.keyPair();
    };

    // Lets time pass, running the timers that come due, each of them to the end
    const advance = async (ms: number) => {
        const end = clock.now + ms;
        for (const timer of timers) {
            if (timer.at <= end) {
                timers.delete(timer);
                clock.now = Math.max(clock.now, timer.at);
                await timer.run();
            }
        }

        clock.now = end;
    };

    return { ...context, app, opened, clock, errors, restart, timers, advance };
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

for (const [ name, args ] of Object.entries({
    generatePassword: [], getDatabaseGroups: [], createNewGroup: [ [ 'a' ] ],
    updateCredentials: [ [ null, 'u', 'p', 'https://example.com' ] ], getTotp: [ [ 'id', '1' ] ],
} as Record<string, any[]>)) {
    test(`A request made by the user is not held back by the delay: ${name}`, async () => {
        const { keepass, app } = loadBackground();
        await keepass.reconnect();
        keepass.isConnected = false;
        keepass.reconnectNotBefore = Infinity;
        const { length } = app.requests;

        await keepass[name](tab, ...args);
        expect(app.requests.slice(length)).toContain('change-public-keys');
    });
}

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
// Connecting because a page is shown
//--------------------------------------------------------------------------

const GAP = 15 * 1000;
const shown = { id: 1, active: true };
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// The extension after the browser has started without Cipher
const startedWithoutCipher = async () => {
    const background = loadBackground();
    background.app.running = false;
    await background.keepass.reconnect(null, 5000);
    await settle();
    background.app.logged.length = 0;
    background.app.told.length = 0;
    background.app.cleared = 0;
    delete background.errors.errorMessage;
    return background;
};

test('A page shown after Cipher was started connects, and the pages are told', async () => {
    const { keepass, kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    clock.now += GAP;

    // False: the page is told on the way, and has nothing to do itself
    expect(await kpxcEvent.onPageShown(shown)).toBe(false);
    await settle();
    expect(keepass.isConnected).toBe(true);
    expect(keepass.isAssociated()).toBe(true);
    expect(app.ports).toBe(2);
    expect(app.told.at(-1)).toMatchObject({ action: 'check_database_hash', connected: true, hash: { new: 'abc' } });

    // On a connection made earlier the page is told to look for itself, and nothing is replaced
    expect(await kpxcEvent.onPageShown(shown)).toBe(true);
    expect(app.ports).toBe(2);
});

test('A page in view beside the active tab is told to look for itself', async () => {
    const { kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    clock.now += GAP;
    expect(await kpxcEvent.onPageShown({ id: 2, active: false })).toBe(true);
    expect(app.ports).toBe(2);
});

test('Browsing without Cipher starts the proxy rarely, and says nothing', async () => {
    const { kpxcEvent, app, clock, errors } = await startedWithoutCipher();

    // 50 pages, one a second
    for (let i = 0; i < 50; i++) {
        clock.now += 1000;
        expect(await kpxcEvent.onPageShown(shown)).toBe(false);
    }

    await settle();
    expect(app.ports - 1).toBe(Math.floor(50000 / GAP));
    expect(app.logged).toEqual([]);
    expect(app.told).toEqual([]);
    expect(app.cleared).toBe(0);
    expect(errors.errorMessage).toBeUndefined();
});

test('A page that came too soon goes live when the gap ends', async () => {
    const { keepass, kpxcEvent, app, clock, timers, advance } = await startedWithoutCipher();
    clock.now += 1000;
    expect(await kpxcEvent.onPageShown(shown)).toBe(false);
    expect(await kpxcEvent.onPageShown({ id: 2, active: false })).toBe(false);
    expect(await kpxcEvent.onPageShown(shown)).toBe(false);
    expect(app.ports).toBe(1);
    expect(timers.size).toBe(1);

    // Cipher is started, and nothing more happens in the browser
    app.running = true;
    const toldTabs: number[] = [];
    keepass.updatePopup = () => toldTabs.push(0);
    await advance(GAP - 1001);
    expect(app.ports).toBe(1);
    await advance(1);
    await settle();
    expect(app.ports).toBe(2);
    expect(keepass.isConnected).toBe(true);
    expect(toldTabs.length).toBeGreaterThan(0);
    // The active tab, and the one in view beside it
    expect(app.told.filter((message: any) => message.connected)).toHaveLength(2);
    expect(keepass.waitingTabs.size).toBe(0);
    expect(timers.size).toBe(0);
});

test('Without Cipher pages start the proxy at most 4 times a minute, and the attempts stop with them', async () => {
    const { kpxcEvent, app, clock, errors, timers, advance } = await startedWithoutCipher();
    const launches: number[] = [];
    const count = () => {
        while (launches.length < app.ports - 1) {
            launches.push(clock.now);
        }
    };

    for (let i = 0; i < 120; i++) {
        await advance(1000);
        count();
        await kpxcEvent.onPageShown(shown);
        count();
        expect(timers.size).toBeLessThanOrEqual(1);
    }

    for (const start of launches) {
        expect(launches.filter(at => at >= start && at < start + 60000).length).toBeLessThanOrEqual(4);
    }

    expect(launches.length).toBeGreaterThanOrEqual(7);

    // No more pages: at most the one deferred attempt, then nothing
    const after = app.ports;
    await advance(GAP);
    expect(app.ports - after).toBeLessThanOrEqual(1);
    expect(timers.size).toBe(0);
    const last = app.ports;
    await advance(3600 * 1000);
    expect(app.ports).toBe(last);
    expect(app.logged).toEqual([]);
    expect(app.told).toEqual([]);
    expect(errors.errorMessage).toBeUndefined();
});

test('A deferred attempt that fails is not followed by another', async () => {
    const { kpxcEvent, app, clock, timers, advance } = await startedWithoutCipher();
    clock.now += 1000;
    await kpxcEvent.onPageShown(shown);
    await advance(GAP);
    expect(app.ports).toBe(2);
    expect(timers.size).toBe(0);
});

test('Connecting from the popup cancels the deferred attempt', async () => {
    const { kpxcEvent, app, clock, timers, advance } = await startedWithoutCipher();
    clock.now += 1000;
    await kpxcEvent.onPageShown(shown);
    expect(timers.size).toBe(1);

    app.running = true;
    await kpxcEvent.onGetStatus(tab, []);
    expect(app.ports).toBe(2);
    expect(timers.size).toBe(0);
    await advance(GAP);
    expect(app.ports).toBe(2);
});

test('A failed attempt made for someone else puts the deferred one off', async () => {
    const { keepass, kpxcEvent, app, clock, timers, advance } = await startedWithoutCipher();
    clock.now += 1000;
    await kpxcEvent.onPageShown(shown);
    clock.now += 9000;
    await keepass.reconnect(tab);
    expect(app.ports).toBe(2);

    await advance(GAP - 1);
    expect(app.ports).toBe(2);
    expect(timers.size).toBe(1);
    await advance(1);
    expect(app.ports).toBe(3);
    expect(timers.size).toBe(0);
});

test('The deferred attempt is left out during a pairing, a waiting request or another attempt', async () => {
    for (const busy of [ 'pairing', 'request', 'attempt' ]) {
        const { keepass, kpxcEvent, messageBuffer, app, clock, timers, advance } = await startedWithoutCipher();
        app.running = true;
        clock.now += 1000;
        await kpxcEvent.onPageShown(shown);
        if (busy === 'pairing') {
            keepass.isAssociating = true;
        } else if (busy === 'request') {
            messageBuffer.buffer.push({});
        } else {
            keepass.pendingKeyExchange = new Promise(() => {});
        }

        await advance(GAP);
        expect(app.ports).toBe(1);
        expect(timers.size).toBe(0);
    }
});

test('Pages shown together make one attempt', async () => {
    const { kpxcEvent, app, clock } = await startedWithoutCipher();
    clock.now += GAP;
    await Promise.all(Array.from({ length: 50 }, () => kpxcEvent.onPageShown(shown)));
    expect(app.ports).toBe(2);

    // The gap is counted from the end of the last attempt, whoever asked for it
    clock.now += GAP - 1;
    await kpxcEvent.onPageShown(shown);
    expect(app.ports).toBe(2);
    clock.now += 1;
    await kpxcEvent.onPageShown(shown);
    expect(app.ports).toBe(3);
});

test('A page waits for a slow proxy as long as the start does', async () => {
    const { keepass, kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    app.delay = 2000;
    clock.now += GAP;
    await kpxcEvent.onPageShown(shown);
    expect(keepass.isConnected).toBe(true);
});

test('A proxy that does not answer is given up without a word', async () => {
    const { keepass, keepassClient, app, clock } = await startedWithoutCipher();
    app.running = true;
    app.silent = true;
    clock.now += GAP;

    expect(await keepass.reconnect(null, 20, true)).toBe(false);
    expect(keepassClient.nativePort).toBeNull();
    expect(app.logged).toEqual([]);
    expect(app.told).toEqual([]);
});

test('Requests arriving while a page is connecting share the connection and its keys', async () => {
    const { keepass, kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    clock.now += GAP;

    const results = await Promise.all([
        kpxcEvent.onPageShown(shown),
        kpxcEvent.onPageShown(shown),
        keepass.testAssociation(tab),
        keepass.reconnect(tab),
        keepass.getDatabaseHash(tab),
    ]);
    expect(results.slice(2)).toEqual([ true, true, 'abc' ]);
    expect(app.ports).toBe(2);
    expect(app.refused).toBe(0);
    expect(keepass.isQuietAttempt).toBe(false);
});

test('A failure is reported to someone who asks while a page is connecting', async () => {
    const { kpxcEvent, app, clock } = await startedWithoutCipher();
    clock.now += GAP;

    const [ , status ] = await Promise.all([ kpxcEvent.onPageShown(shown), kpxcEvent.onGetStatus(tab, []) ]);
    expect(status).toMatchObject({ keePassXCAvailable: false, error: 'errorMessageTimeout' });
    expect(app.logged.join()).toContain('errorMessageTimeout');
});

test('Losing a connection that a page made is reported as before', async () => {
    const { keepass, kpxcEvent, app, clock, restart } = await startedWithoutCipher();
    app.running = true;
    clock.now += GAP;
    await kpxcEvent.onPageShown(shown);
    await settle();
    app.told.length = 0;

    restart();
    app.running = false;
    await keepass.getDatabaseHash(tab);
    await settle();
    expect(app.cleared).toBe(1);
    expect(app.told.at(-1)).toMatchObject({ action: 'check_database_hash', connected: false });
});

test('A locked Cipher is connected, and is not asked to unlock', async () => {
    const { keepass, kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    app.locked = true;
    clock.now += GAP;

    await kpxcEvent.onPageShown(shown);
    await settle();
    expect(keepass.isConnected).toBe(true);
    expect(keepass.isDatabaseClosed).toBe(true);
    expect(app.told.at(-1)).toMatchObject({ connected: true, hash: { new: '' } });

    clock.now += GAP;
    expect(await kpxcEvent.onPageShown(shown)).toBe(true);
    expect(app.ports).toBe(2);
    expect(app.unlockRequests).toBe(0);
});

test('A pairing in progress is not disturbed by a page', async () => {
    const { keepass, kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    clock.now += GAP;
    keepass.isAssociating = true;
    await kpxcEvent.onPageShown(shown);
    expect(app.ports).toBe(1);
});

test('A page beside the active one waits for the connection that another page is making', async () => {
    const { keepass, kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    app.delay = 20;
    clock.now += GAP;

    // Both halves of a split view are loaded at once
    const beside = { id: 2, active: false };
    const results = await Promise.all([ shown, beside ].map(async (tab) => {
        const answer = await kpxcEvent.onPageShown(tab);
        return [ answer, keepass.isDatabaseClosed ];
    }));
    // The safe is known to be open by the time the page looks
    expect(results).toEqual([ [ false, false ], [ true, false ] ]);
    expect(app.ports).toBe(2);
});

test('Someone who asks is not given the failure of an attempt made for a page', async () => {
    for (const ask of [ 'popup', 'reload', 'fill' ]) {
        const { keepass, keepassClient, kpxcEvent, app, clock } = await startedWithoutCipher();
        clock.now += GAP;
        // This proxy never answers, and Cipher is started meanwhile
        app.running = true;
        app.silent = true;
        const forPage = keepass.reconnect(null, 50, true);
        await new Promise(resolve => setTimeout(resolve, 20));
        const abandoned = keepassClient.nativePort;
        const asked = {
            popup: () => kpxcEvent.onGetStatus(tab, []).then((s: any) => s.associated),
            reload: () => keepass.reconnect(tab),
            fill: () => keepass.checkConnection(tab),
        }[ask]!();
        // More than one at a time
        const again = keepass.autoReconnect(tab, true);
        app.silent = false;

        expect(await forPage).toBe(false);
        expect(await asked).toBe(true);
        expect(await again).toBe(true);
        expect(keepassClient.nativePort).not.toBe(abandoned);
        expect(app.ports).toBe(3);
        expect(app.refused).toBe(0);
    }
});

test('Reloading the status during an attempt made for a page tells what is wrong', async () => {
    const { keepass, kpxcEvent, clock } = await startedWithoutCipher();
    clock.now += GAP;
    const forPage = kpxcEvent.onPageShown(shown);
    expect(keepass.isQuietAttempt).toBe(true);
    expect(await kpxcEvent.onReconnect(tab)).toMatchObject({ keePassXCAvailable: false, error: 'errorMessageTimeout' });
    await forPage;
});

test('A clock that was set back does not keep pages from connecting', async () => {
    const { keepass, kpxcEvent, app, clock } = await startedWithoutCipher();
    app.running = true;
    clock.now -= 3600 * 1000;
    await kpxcEvent.onPageShown(shown);
    expect(keepass.isConnected).toBe(true);
});

test('Only the browser can tell that a page is shown', async () => {
    const script = source('content/cipher-bridge.js');
    const start = script.indexOf('kpxc.pageShown = async function');
    const end = script.indexOf('\n};\n', script.indexOf('kpxc.watchForCipher = function')) + 4;
    const listeners: Record<string, any> = {};
    const target = { addEventListener: (type: string, listener: any) => listeners[type] = listener };
    const sent: string[] = [];
    const window: any = { ...target };
    window.self = window.top = window;
    const context: any = vm.createContext({
        window,
        document: { ...target, visibilityState: 'visible' },
        kpxc: {},
        sendMessage: async (action: string) => {
            sent.push(action);
        },
    });
    vm.runInContext(script.slice(start, end), context);
    context.kpxc.watchForCipher();
    expect(sent).toHaveLength(1);

    listeners.visibilitychange({ isTrusted: false });
    listeners.pageshow({ isTrusted: false, persisted: true });
    expect(sent).toHaveLength(1);
    listeners.visibilitychange({ isTrusted: true });
    listeners.pageshow({ isTrusted: true, persisted: true });
    listeners.pageshow({ isTrusted: true, persisted: false });
    expect(sent).toHaveLength(3);

    // Not in a frame
    window.top = {};
    listeners.visibilitychange({ isTrusted: true });
    expect(sent).toHaveLength(3);
});

test('A page that wakes the service worker shares the attempt made at startup', async () => {
    for (const running of [ true, false ]) {
        // A new worker: nothing is remembered from before
        const { keepass, kpxcEvent, app } = loadBackground();
        app.running = running;
        const listeners: any[] = [];
        const event = { addListener: () => {} };
        const step = async () => {};
        keepass.migrateKeyRing = step;
        keepass.updateDatabase = step;
        load([ 'background/init.js' ], [], {
            tr: (key: string) => key,
            logError: () => {},
            browser: {
                runtime: { onMessage: { addListener: (listener: any) => listeners.push(listener) }, onInstalled: event },
                webNavigation: { onCommitted: event },
                commands: { onCommand: event },
                contextMenus: { onClicked: event, removeAll: step, create: step },
            },
            kpxcEvent: { onMessage: () => kpxcEvent.onPageShown(shown) },
            keepass,
            page: { initBrowser: step, initSettings: step, removeStaleStorage: step, initSitePreferences: step },
            tabs: { initOpenedTabs: step, initListeners: step },
            credentials: { restoreTimers: step },
            httpAuth: { init: step },
        });

        await listeners[0]({ action: 'page_shown' }, {});
        await settle();
        expect(app.ports).toBe(1);
        expect(keepass.isConnected).toBe(running);
    }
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

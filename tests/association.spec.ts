import { test, expect } from '@playwright/test';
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

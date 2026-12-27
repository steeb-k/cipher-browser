import { test, expect, Frame, Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..', 'cipher-bridge');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const messages = JSON.parse(source('_locales/en/messages.json'));
const PASSWORD = 'Generated-1';

// The content scripts in a page with these fields, and a stand-in for the background
const openPage = async (page: Page, body: string, options: { locked?: boolean, settings?: object,
    submitted?: object, frame?: { url: string, sandbox?: string } } = {}) => {
    const { frame } = options;
    const sandbox = frame?.sandbox === undefined ? '' : `sandbox="${frame.sandbox}"`;
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
        body: `<!DOCTYPE html><html><body>${frame && route.request().url() === 'http://site.test/'
            ? `<iframe src="${frame.url}" ${sandbox}></iframe>` : body}</body></html>` }));
    await page.goto('http://site.test/');
    // The content scripts go into the frame, when there is one
    const target = frame ? page.frames()[1] : page.mainFrame();
    await target.addScriptTag({ content: `
        const messages = ${JSON.stringify(messages)};
        window.app = { locked: ${!!options.locked}, running: true, supported: true, paired: true, error: undefined,
            password: '${PASSWORD}', generated: 0, waiters: [], listeners: [], notes: [], replies: [], delayed: false };
        const settings = Object.assign({ showNotifications: true, sitePreferences: [], showLoginFormIcon: true,
            usePasswordGeneratorIcons: true }, ${JSON.stringify(options.settings ?? {})});
        const replies = {
            load_settings: () => settings,
            get_status: () => ({ keePassXCAvailable: app.running, databaseClosed: app.locked, configured: app.paired,
                error: app.error }),
            is_connected: () => app.running,
            // The first connection tells what Cipher can do
            reconnect: () => ({ keePassXCAvailable: app.running = !!app.starts }),
            is_iframe_allowed: () => true,
            password_get_filled: () => false,
            retrieve_credentials: () => [],
            get_connected_database: () => ({ identifier: 'Browser', hash: 'abc' }),
            page_get_submitted: () => (${JSON.stringify(options.submitted ?? null)}),
            get_features_list: () => ({ passwordGenerator: app.running && app.supported }),
            wait_for_unlock: () => new Promise(resolve => app.waiters.push(resolve)),
            generate_password: () => {
                app.generated++;
                const password = app.password && app.password + (app.delayed ? app.generated : '');
                return app.delayed ? new Promise(resolve => app.replies.push(() => resolve(password))) : password;
            },
        };
        window.chrome = window.browser = {
            i18n: { getMessage: (key) => messages[key]?.message ?? '' },
            runtime: {
                getURL: (file) => 'http://site.test/extension/' + file,
                onMessage: { addListener: (listener) => app.listeners.push(listener) },
                sendMessage: async ({ action, args }) => replies[action]?.(args),
            },
            storage: { local: { get: async () => ({}) }, onChanged: { addListener: () => {} } },
        };` });

    const scripts = JSON.parse(source('manifest.json')).content_scripts[0].js
        .filter((file: string) => !file.includes('polyfill'));
    await target.addScriptTag({ content: scripts.map(source).join('\n;\n') });
    await target.evaluate(`kpxcUI.createNotification = (type, message) => app.notes.push(message)`);
    await target.waitForTimeout(50);
    return target;
};

const input = (id: string, autocomplete = '', type = 'password', more = '') =>
    `<input id="${id}" type="${type}" ${autocomplete && `autocomplete="${autocomplete}"`} ${more}>`;
const form = (...inputs: string[]) => `<form action="/x">${inputs.join('')}</form>`;
const user = input('user', 'username', 'text', 'value="carol"');

// As the shortcut and the context menu do it
const generate = async (page: Page | Frame, id: string) => {
    await page.focus(`#${id}`);
    await page.evaluate(`app.listeners.forEach(f => void f({ action: 'show_password_generator' }))`);
    await page.waitForTimeout(50);
};
const filled = (page: Page | Frame) => page.evaluate(() =>
    Array.from(document.querySelectorAll('input')).filter(e => e.value.startsWith('Generated')).map(e => e.id));
const notes = (page: Page | Frame) => page.evaluate('app.notes') as Promise<string[]>;

const current = input('c', 'current-password');
const pair = [ input('n', 'new-password'), input('r', 'new-password') ];
for (const [ name, body, focused, expected ] of [
    [ 'new password', form(user, ...pair), 'n', [ 'n', 'r' ] ],
    [ 'repeated password', form(user, ...pair), 'r', [ 'n', 'r' ] ],
    [ 'new password beside the current one', form(current, ...pair), 'n', [ 'n', 'r' ] ],
    [ 'current password', form(current, ...pair), 'c', [ 'n', 'r' ] ],
    [ 'current password without hints', form(input('c'), input('n'), input('r')), 'c', [ 'n', 'r' ] ],
    [ 'repeated password without hints', form(input('c'), input('n'), input('r')), 'r', [ 'n', 'r' ] ],
    [ 'current password known by its name', form(input('old_password'), input('n')), 'old_password', [ 'n' ] ],
    [ 'second of two fields without hints', form(input('a'), input('b')), 'b', [ 'b' ] ],
    [ 'first of two fields without hints', form(input('a'), input('b')), 'a', [ 'a', 'b' ] ],
    [ 'lone field', form(user, input('n')), 'n', [ 'n' ] ],
    [ 'field followed by the form for logging in', form(user, input('n')) + form(input('p')), 'n', [ 'n' ] ],
    [ 'field outside the form for logging in', form(input('p')) + pair.join(''), 'n', [ 'n', 'r' ] ],
    [ 'revealed password', form(user, input('n', 'new-password', 'text'), pair[1]), 'n', [ 'n', 'r' ] ],
    [ 'field with a hidden one after it', form(input('n'), input('h', '', 'password', 'style="display: none"')), 'n', [ 'n' ] ],
] as const) {
    test(`Generated password: ${name}`, async ({ page }) => {
        await openPage(page, body);
        await generate(page, focused);
        expect(await filled(page)).toEqual(expected);
        expect(await notes(page)).toEqual([]);
        expect(await page.evaluate('app.generated')).toBe(1);
    });
}

test('A generated password is not written into other elements', async ({ page }) => {
    await openPage(page, form(user, ...pair) + '<textarea id="text"></textarea><button id="button">Go</button>');
    for (const id of [ 'user', 'text', 'button' ]) {
        await generate(page, id);
    }

    expect(await filled(page)).toEqual([]);
    expect(await page.evaluate(`document.querySelector('#text').value + document.querySelector('#button').value`)).toBe('');
    expect(await page.evaluate('app.generated')).toBe(0);
    expect(await notes(page)).toEqual(Array(3).fill(messages.passwordGeneratorChooseField.message));
});

test('The shortcut is left to the frame that has the focus', async ({ page }) => {
    await openPage(page, form(...pair) + '<iframe id="frame" srcdoc="<input>"></iframe>');
    await generate(page, 'frame');
    await page.focus('#n');
    await page.evaluate('document.hasFocus = () => false');
    await page.evaluate(`app.listeners.forEach(f => void f({ action: 'show_password_generator' }))`);

    expect(await page.evaluate('app.generated')).toBe(0);
    expect(await notes(page)).toEqual([]);
});

test('A field in an open shadow root is found', async ({ page }) => {
    await openPage(page, '<div id="host"></div>');
    // The content scripts share the page here, and make attachShadow close every root
    await page.evaluate(`document.querySelector('#host')._attachShadow({ mode: 'open' }).innerHTML = '${input('n')}'`);
    await generate(page, 'host >> #n');
    expect(await page.locator('#host >> #n').inputValue()).toBe(PASSWORD);
});

test('A password that is too long is not filled, and the page says so', async ({ page }) => {
    await openPage(page, form(input('n', 'new-password'), input('r', 'new-password', 'password', 'maxlength="6"')));
    await generate(page, 'n');
    expect(await filled(page)).toEqual([]);
    expect(await notes(page)).toEqual([ messages.passwordGeneratorErrorTooLong.message ]);
});

test('A locked safe is unlocked first', async ({ page }) => {
    await openPage(page, form(...pair), { locked: true });
    await generate(page, 'n');
    expect(await notes(page)).toEqual([ messages.passwordGeneratorWaitingForUnlock.message ]);

    await page.evaluate('app.locked = false; app.waiters.shift()(true)');
    await expect.poll(() => filled(page)).toEqual([ 'n', 'r' ]);

    await page.evaluate(`app.locked = true; document.querySelector('#n').value = document.querySelector('#r').value = ''`);
    await generate(page, 'n');
    await page.evaluate('app.waiters.shift()(false)');
    await expect.poll(() => notes(page)).toContain(messages.passwordGeneratorStillLocked.message);
    expect(await filled(page)).toEqual([]);
});

test('Every failure is explained', async ({ page }) => {
    await openPage(page, form(...pair));
    const attempt = async (state: string) => {
        await page.evaluate(`app.notes = []; Object.assign(app, ${state})`);
        await generate(page, 'n');
        return (await notes(page)).join();
    };

    // Before the first connection it is not known what Cipher can do
    expect(await attempt('{ running: false }')).toBe(messages.errorNotConnected.message);
    expect(await attempt('{ running: true, supported: false }')).toBe(messages.passwordGeneratorNotSupported.message);
    expect(await attempt(`{ supported: true, password: '', paired: false }`)).toBe(messages.popupNotConfigured.message);
    expect(await attempt(`{ paired: true, error: 'the generator returned nothing' }`)).toBe('the generator returned nothing');
    expect(await attempt('{ error: undefined }')).toBe(messages.errorMessageUnknown.message);
    expect(await filled(page)).toEqual([]);

    // Started since then
    expect(await attempt(`{ password: '${PASSWORD}', running: false, starts: true }`)).toBe('');
    expect(await filled(page)).toEqual([ 'n', 'r' ]);
});

test('Cipher quitting during a request is explained', async ({ page }) => {
    await openPage(page, form(...pair));
    await page.evaluate('app.delayed = true; app.password = undefined');
    await generate(page, 'n');
    await page.evaluate('app.running = false; app.replies[0]()');
    await expect.poll(() => notes(page)).toEqual([ messages.errorNotConnected.message ]);
});

for (const [ name, url, sandbox ] of [
    [ 'a subdomain', 'http://login.site.test/frame', undefined ],
    [ 'another site', 'http://other.test/frame', undefined ],
    [ 'a sandbox', 'http://site.test/frame', 'allow-scripts' ],
] as const) {
    test(`No password is generated in a frame of ${name}`, async ({ page }) => {
        const frame = await openPage(page, form(...pair), { frame: { url, sandbox } });
        await generate(frame, 'n');
        expect(await notes(frame)).toEqual([ messages.passwordGeneratorEmbeddedPage.message ]);
        expect(await frame.evaluate('app.generated')).toBe(0);
        expect(await filled(frame)).toEqual([]);
    });
}

test('A password is generated in a frame of the same site', async ({ page }) => {
    const frame = await openPage(page, form(...pair), { frame: { url: 'http://site.test/frame' } });
    await generate(frame, 'n');
    expect(await filled(frame)).toEqual([ 'n', 'r' ]);
    expect(await notes(frame)).toEqual([]);
});

test('Only the last of several requests is filled', async ({ page }) => {
    await openPage(page, form(...pair));
    await page.evaluate('app.delayed = true');
    await generate(page, 'n');
    await generate(page, 'r');
    await page.evaluate('app.replies[1](); app.replies[0]()');
    await page.waitForTimeout(50);
    expect(await page.locator('#n').inputValue()).toBe(`${PASSWORD}2`);
    expect(await page.locator('#r').inputValue()).toBe(`${PASSWORD}2`);
});

test('A field for a new password has the icon of the generator', async ({ page }) => {
    const icons = () => page.evaluate(`[ kpxcUsernameIcons.icons, kpxcPasswordIcons.icons ].map(icons => icons.map(i => i.inputField.id))`);
    await openPage(page, form(pair[0]));
    await expect.poll(icons).toEqual([ [], [ 'n' ] ]);
    // It works without a saved login, and looks like it
    await expect.poll(() => page.evaluate('kpxcPasswordIcons.icons[0].icon.style.filter')).toBe('saturate(100%)');

    await openPage(page, form(pair[0]), { settings: { usePasswordGeneratorIcons: false } });
    await expect.poll(icons).toEqual([ [ 'n' ], [] ]);
    await openPage(page, form(current));
    await expect.poll(icons).toEqual([ [ 'c' ], [] ]);
});

test('A password without a username is offered on a page without fields', async ({ page }) => {
    const submitted = { submitted: true, username: '', password: PASSWORD, url: 'http://site.test', oldCredentials: [] };
    await openPage(page, '<p>Your password was changed.</p>', { submitted, settings: { showLoginNotifications: true } });
    await expect.poll(() => page.evaluate('kpxcBanner.created && kpxcBanner.credentials.password')).toBe(PASSWORD);
});

test('A banner made by a frame goes away with it', () => {
    const script = source('content/banner.js');
    const start = script.indexOf('// Its buttons do nothing once this frame is gone');
    const code = script.slice(script.indexOf('if (window.self', start), script.indexOf('\n    }\n};', start));

    for (const isFrame of [ true, false ]) {
        const listeners: Record<string, () => void> = {};
        const self = {};
        const removed: string[] = [];
        const kpxcBanner = { created: true };
        const window = { self, top: isFrame ? {} : self, addEventListener: (name: string, f: () => void) => listeners[name] = f };
        new Function('window', 'wrapper', 'kpxcBanner', code)(window, { remove: () => removed.push('wrapper') }, kpxcBanner);
        listeners.pagehide?.();
        expect(removed).toEqual(isFrame ? [ 'wrapper' ] : []);
        expect(kpxcBanner.created).toBe(!isFrame);
    }
});

import { test, expect, Page } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.join(__dirname, '..', 'cipher-bridge');
const source = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const manifest = JSON.parse(source('manifest.json'));

// How long the stand-in takes to answer. A submitted login that needs an answer before it is sent off is lost.
const REPLY_DELAY = 100; // ms
const TRIES = 10;

//--------------------------------------------------------------------------
// Background
//--------------------------------------------------------------------------

// The real handling of submitted logins, with the storage in memory. Each use of the storage takes a moment.
const loadBackground = () => {
    const stored: Record<string, any> = {};
    const tabInfo = { loginId: undefined as string | undefined };
    const later = () => new Promise(resolve => setTimeout(resolve, 5));
    const context: any = vm.createContext({
        URL,
        setTimeout: () => 0,
        keepass: { isAssociated: () => true },
        page: { getLoginId: async () => tabInfo.loginId },
        browser: { storage: { session: {
            get: async (key: string) => {
                await later();
                return { [key]: structuredClone(stored[key]) };
            },
            set: async (items: object) => {
                await later();
                Object.assign(stored, structuredClone(items));
            },
            remove: async (key: string) => {
                await later();
                delete stored[key];
            },
        } } },
    });
    vm.runInContext(source('common/global.js'), context);
    vm.runInContext(source('background/credentials.js'), context);
    return { credentials: vm.runInContext('credentials', context), stored, tabInfo };
};

const tab = { id: 1 };
const submission = (username: string | null = 'alice', password = 'secret', entries: object[] = [], state = {}) =>
    [ username, password, 'http://site.test/', entries, state ];

test('A submitted login is there for whoever asks right after it', async () => {
    const { credentials } = loadBackground();
    const storing = credentials.submitCredentials(tab, submission());
    expect(await credentials.getSubmittedCredentials(tab)).toMatchObject({ username: 'alice', password: 'secret' });
    expect(await storing).toBe('alice');
});

test('Counting the redirect does not undo the login submitted before it', async () => {
    const { credentials, stored } = loadBackground();
    await credentials.submitCredentials(tab, submission('alice', 'old'));
    await Promise.all([
        credentials.submitCredentials(tab, submission('alice', 'new')),
        credentials.incrementRedirectCount(1),
    ]);
    expect(stored['1']).toMatchObject({ username: 'alice', password: 'new', redirectCount: 1 });
});

test('A login that is saved already is not kept', async () => {
    const { credentials, stored } = loadBackground();
    const entries = [ { login: 'alice', password: 'secret', uuid: 'u1' } ];
    expect(await credentials.submitCredentials(tab, submission('alice', 'secret', entries))).toBeUndefined();
    expect(stored).toEqual({});
});

test('The username of a form without a field for it comes from the login used, or the step before', async () => {
    const { credentials, tabInfo } = loadBackground();
    const entries = [ { login: 'alice', password: 'a', uuid: 'u1' }, { login: 'bob', password: 'b', uuid: 'u2' } ];
    expect(await credentials.submitCredentials(tab, submission(null, 'new', entries))).toBe('');
    tabInfo.loginId = 'u2';
    expect(await credentials.submitCredentials(tab, submission(null, 'new', entries))).toBe('bob');

    await credentials.clearSubmittedCredentials(tab);
    await credentials.submitCredentials(tab, submission('carol', ''));
    expect(await credentials.submitCredentials(tab, submission(null, 'new'))).toBe('carol');
});

test('A typed username is not replaced by the one submitted before', async () => {
    const { credentials } = loadBackground();
    const typed = { hasUsername: true, isTypedUsername: true };
    await credentials.submitCredentials(tab, submission('alcie', 'secret', [], typed));
    expect(await credentials.submitCredentials(tab, submission('alice', 'secret', [], typed))).toBe('alice');

    // As when the first of two steps is corrected
    await credentials.submitCredentials(tab, submission('carlo', '', [], typed));
    expect(await credentials.submitCredentials(tab, submission('carol', '', [], typed))).toBe('carol');
});

test('A username the page only shows gives way to the one typed in the step before', async () => {
    const { credentials } = loadBackground();
    const shown = { hasUsername: true, isTypedUsername: false };
    await credentials.submitCredentials(tab, submission('carol', ''));
    expect(await credentials.submitCredentials(tab, submission('c***l', 'secret', [], shown))).toBe('carol');
    // After a complete login it can be of another user
    expect(await credentials.submitCredentials(tab, submission('bob', 'secret', [], shown))).toBe('bob');
});

test('A username submitted on one site is not used on another', async () => {
    const { credentials } = loadBackground();
    await credentials.submitCredentials(tab, submission('mallory', ''));
    expect(await credentials.submitCredentials(tab, [ null, 'secret', 'http://other.test/', [], {} ])).toBe('');
});

test('The next page is told if the login is from another site', async () => {
    const { credentials } = loadBackground();
    await credentials.submitCredentials(tab, submission());
    expect(await credentials.getSubmittedCredentials({ id: 1, url: 'http://www.site.test/in' }))
        .toMatchObject({ isOtherSite: false });
    expect(await credentials.getSubmittedCredentials({ id: 1, url: 'http://bank.test/' }))
        .toMatchObject({ isOtherSite: true });
});

test('A wrong password is forgotten once the saved one has been submitted', async () => {
    const { credentials, stored } = loadBackground();
    const entries = [ { login: 'alice', password: 'secret', uuid: 'u1' } ];
    const typed = { hasUsername: true, isTypedUsername: true };
    expect(await credentials.submitCredentials(tab, submission('alice', 'typo', entries, typed))).toBe('alice');
    expect(await credentials.submitCredentials(tab, submission('alice', 'secret', entries, typed))).toBeUndefined();
    expect(stored).toEqual({});
});

test('A login that cannot be stored does not hold up the next one', async () => {
    const { credentials, stored } = loadBackground();
    const failing = credentials.inOrder(1, async () => { throw new Error('storage'); })
        .catch((e: Error) => e.message);
    const next = credentials.submitCredentials(tab, submission());
    expect(await failing).toBe('storage');
    expect(await next).toBe('alice');
    expect(stored['1']).toMatchObject({ username: 'alice' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(credentials.pending.size).toBe(0);
});

//--------------------------------------------------------------------------
// Pages that leave at once
//--------------------------------------------------------------------------

const form = (script = '', action = '/redirect') => `<!DOCTYPE html><html><body>
    <form method="post" action="${action}">
        <input type="text" id="user" name="user"><input type="password" id="pass" name="pass">
        <button id="go">Go</button>
    </form>${script}</body></html>`;
const onSubmit = (body: string) =>
    `<script>document.forms[0].addEventListener('submit', async e => { ${body} });</script>`;
const DONE = '<!DOCTYPE html><html><body><p>Done</p></body></html>';
const PAGES: Record<string, string> = {
    '/303': form(),
    '/200': form('', '/answer'),
    '/location': form(onSubmit(`e.preventDefault(); location = '/done';`)),
    '/fetch': form(onSubmit(`e.preventDefault(); await fetch('/answer', { method: 'POST' }); location = '/done';`)),
    '/stopped': form(`<script>document.querySelector('#go').addEventListener('click', e => {
        e.preventDefault();
        e.stopImmediatePropagation();
    });</script>`),
    '/reset': form(onSubmit(`e.preventDefault(); e.target.reset(); location = '/done';`)),
};

let server: http.Server;
let base: string;

test.beforeAll(async () => {
    server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
            if (request.url === '/redirect') {
                response.writeHead(303, { location: '/done' }).end();
                return;
            }

            const body = request.method === 'POST' || request.url === '/done' ? DONE : PAGES[request.url!];
            response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' }).end(body);
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
});

test.afterAll(() => {
    server.closeAllConnections();
    server.close();
});

// The content scripts on every page of the tab, with their messages going to the background in this process
const install = async (page: Page, background: ReturnType<typeof loadBackground>) => {
    const { credentials } = background;
    const messages = JSON.parse(source('_locales/en/messages.json'));
    const settings = { showLoginNotifications: true, showNotifications: true, sitePreferences: [],
        autoRetrieveCredentials: true, redirectAllowance: 3, showLoginFormIcon: false, useObserver: false };
    const replies: Record<string, (args: any) => any> = {
        load_settings: () => settings,
        get_status: () => ({ keePassXCAvailable: true, databaseClosed: false }),
        is_iframe_allowed: () => true,
        get_connected_database: () => ({ identifier: 'Browser', hash: 'abc' }),
        retrieve_credentials: () => [],
        page_get_submitted: () => credentials.getSubmittedCredentials(tab),
        page_get_redirect_count: () => credentials.getRedirectCount(1),
        page_clear_submitted: () => credentials.clearSubmittedCredentials(tab),
        page_submit: args => credentials.submitCredentials(tab, args),
    };
    await page.exposeFunction('toBackground', async (message: string) => {
        const { action, args } = JSON.parse(message);
        // It starts on the message as it arrives, and the answer takes its time
        const reply = await replies[action]?.(args);
        await new Promise(resolve => setTimeout(resolve, REPLY_DELAY));
        return reply;
    });

    const scripts = manifest.content_scripts[0].js.filter((file: string) => !file.includes('polyfill'));
    await page.addInitScript({ content: `
        window.addEventListener('DOMContentLoaded', () => {
            const messages = ${JSON.stringify(messages)};
            window.chrome = window.browser = {
                i18n: { getMessage: key => messages[key]?.message ?? '' },
                runtime: {
                    getURL: file => '${base}/' + file,
                    onMessage: { addListener: () => {} },
                    sendMessage: message => window.toBackground(JSON.stringify(message)),
                },
                storage: { local: { get: async () => ({}) }, onChanged: { addListener: () => {} } },
            };
            ${scripts.map(source).join('\n;\n')}
            window.bridge = { banner: kpxcBanner, form: kpxcForm };
        });` });
};

for (const [ name, url, enter ] of [
    [ 'redirected after the post', '/303', false ],
    [ 'answered without a form', '/200', false ],
    [ 'leaving by script', '/location', false ],
    [ 'leaving after a request of its own', '/fetch', false ],
    [ 'emptying the form as it leaves', '/reset', false ],
    [ 'submitted with Enter', '/303', true ],
] as const) {
    test(`A login is offered for saving when the page is ${name}`, async ({ page }) => {
        test.setTimeout(180 * 1000);
        const background = loadBackground();
        await install(page, background);
        let kept = 0;
        let offered = 0;
        for (let i = 0; i < TRIES; i++) {
            await page.goto(base + url);
            await page.waitForFunction('window.bridge?.form.savedForms.length > 0');
            await page.fill('#user', `user${i}`);
            await page.fill('#pass', 'secret');
            await (enter ? page.press('#pass', 'Enter', { noWaitAfter: true })
                : page.click('#go', { noWaitAfter: true }));

            await page.waitForSelector('text=Done');
            const banner = await page.waitForFunction('window.bridge?.banner.created', undefined, { timeout: 15 * 1000 })
                .catch(() => undefined);
            kept += background.stored['1']?.username === `user${i}` ? 1 : 0;
            offered += banner ? 1 : 0;

            await background.credentials.clearSubmittedCredentials(tab);
        }

        expect({ kept, offered }).toEqual({ kept: TRIES, offered: TRIES });
    });
}

test('A submit that the page stops is not offered for saving', async ({ page }) => {
    const background = loadBackground();
    await install(page, background);
    await page.goto(base + '/stopped');
    await page.waitForFunction('window.bridge?.form.savedForms.length > 0');
    await page.fill('#user', 'alice');
    await page.fill('#pass', 'secret');
    await page.click('#go');
    await page.waitForTimeout(500);
    expect(background.stored).toEqual({});
    expect(await page.evaluate('window.bridge.banner.created')).toBe(false);
});

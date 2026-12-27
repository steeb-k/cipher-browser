'use strict';

/**
 * @Object credentials
 * Handles credential saving, and storing submitted credentials temporarily to session storage.
 */
const credentials = {};

// The usual ones in suffixes like co.uk and com.au, in place of the full list of public suffixes
const SECOND_LEVEL_SUFFIXES = [ 'ac', 'co', 'com', 'edu', 'go', 'gob', 'gouv', 'gov', 'ltd', 'mil', 'ne', 'net',
    'nom', 'or', 'org', 'plc', 'sch' ];

// Hosts under these belong to whoever has registered them. A few well-known ones, for the same reason.
const SHARED_SUFFIXES = [ 'appspot.com', 'azurewebsites.net', 'blogspot.com', 'cloudfront.net', 'duckdns.org',
    'firebaseapp.com', 'fly.dev', 'github.io', 'gitlab.io', 'glitch.me', 'herokuapp.com', 'myshopify.com', 'neocities.org',
    'netlify.app', 'ngrok.io', 'onrender.com', 'pages.dev', 'surge.sh', 'vercel.app', 'web.app', 'weebly.com',
    'wixsite.com', 'wordpress.com', 'workers.dev' ];

// The work on a tab's submitted login that is under way
credentials.pending = new Map();

// Runs the task when those started before it for the same tab are done. Reading and writing take time, and a
// read or a write that overtook the storing of a submitted login would miss it or undo it.
credentials.inOrder = function(tabId, task) {
    const key = String(tabId);
    const result = (credentials.pending.get(key) ?? Promise.resolve()).then(task);
    const done = result.catch(() => {}).then(() => {
        if (credentials.pending.get(key) === done) {
            credentials.pending.delete(key);
        }
    });
    credentials.pending.set(key, done);
    return result;
};

// To be called in order only, as is writeSubmitted
const readSubmitted = async function(tabId) {
    const key = String(tabId);
    const creds = (await browser.storage.session.get(key))[key];

    // The timer does not run while the background script is suspended
    if (creds && Date.now() - creds.time > SUBMITTED_CREDENTIALS_LIFETIME) {
        await browser.storage.session.remove(key);
        return undefined;
    }

    return creds;
};

const writeSubmitted = async function(tabId, args) {
    const [ submitted, username, password, url, oldCredentials, state = {} ] = args;
    const { awaitingUnlock = false, unchecked = false, database, fromFrameAt } = state;
    const time = Date.now();
    await browser.storage.session.set({ [String(tabId)]: {
        awaitingUnlock: awaitingUnlock,
        database: database,
        fromFrameAt: fromFrameAt,
        oldCredentials: oldCredentials,
        password: password,
        redirectCount: 0,
        submitted: submitted,
        time: time,
        unchecked: !awaitingUnlock && (unchecked || !keepass.isAssociated()),
        url: url,
        username: username
    } });

    credentials.clearWhenExpired(String(tabId), time, SUBMITTED_CREDENTIALS_LIFETIME);
};

const changeRedirectCount = function(tabId, change) {
    return credentials.inOrder(tabId, async () => {
        const creds = await readSubmitted(tabId);
        if (creds) {
            creds.redirectCount = change(creds.redirectCount);
            await browser.storage.session.set({ [String(tabId)]: creds });
        }
    });
};

credentials.clearRedirectCount = async function(tabId) {
    await changeRedirectCount(tabId, () => 0);
};

credentials.getRedirectCount = async function(tabId) {
    if (!tabId) {
        return 0;
    }

    const creds = await credentials.inOrder(tabId, () => readSubmitted(tabId));
    return creds ? creds.redirectCount : 0;
};

credentials.incrementRedirectCount = async function(tabId) {
    await changeRedirectCount(tabId, count => count + 1);
};

// Takes a tab ID, or the tab itself when called by a content script's message
credentials.clearSubmittedCredentials = async function(tab) {
    const tabId = tab?.id ?? tab;
    await credentials.inOrder(tabId, () => browser.storage.session.remove(String(tabId)));
};

credentials.getSubmittedCredentials = async function(tab) {
    if (!tab?.id) {
        return {};
    }

    const creds = await credentials.inOrder(tab.id, () => readSubmitted(tab.id));
    return creds && { ...creds, isOtherSite: Boolean(tab.url) && !isSameSite(creds.url, tab.url) };
};

/**
 * Takes what a content script has read from a submitted form, and keeps it for the tab. It comes in one message,
 * as the page may be gone right after. A username of null is that of the login used for the tab.
 * Returns the username it was kept with, or nothing if the login is saved already.
 */
credentials.submitCredentials = async function(tab, args = []) {
    if (!tab?.id) {
        return undefined;
    }

    const [ typed, password, url, oldCredentials = [], state = {} ] = args;
    // Asked for at once: the logins of the tab are forgotten when the next page begins to load
    const loginId = typed === null ? page.getLoginId(tab) : undefined;

    return await credentials.inOrder(tab.id, async () => {
        let username = typed;
        if (username === null) {
            const uuid = await loginId;
            username = oldCredentials.find(c => uuid && c.uuid === uuid)?.login ?? '';
        }

        // The step before knows the username if this form does not (input has been removed etc.), or if it only shows
        // one, which can be masked. What has been typed is right, and so is any username after a complete login: that
        // one can be of another user.
        const previous = await readSubmitted(tab.id);
        const isOwnUsername = state.isTypedUsername || (state.hasUsername && previous?.password);
        if (previous?.username && !isOwnUsername && isSameSite(previous.url, url)) {
            username = previous.username;
        }

        if (oldCredentials.some(c => c.login === username && c.password === password)) {
            // An attempt with another password before this one was a wrong one, and must not be offered any more
            if (previous?.username === username) {
                await browser.storage.session.remove(String(tab.id));
            }

            return undefined;
        }

        if (state.passwordFilled) {
            page.passwordFilled = true;
        }

        await writeSubmitted(tab.id, [ true, username, password, url, oldCredentials,
            { unchecked: state.unchecked, fromFrameAt: state.fromFrameAt } ]);
        return username;
    });
};

/**
 * Keeps a submitted login for its tab. The last argument tells what is still to be done with it:
 * awaitingUnlock   Saving was asked for, and needs the safe to be unlocked first
 * unchecked        It is not known yet if the login is in the safe. Also set if the safe turns out not to be open.
 * database         Hash of the safe the oldCredentials are from
 */
credentials.setSubmittedCredentials = async function(tab, args = []) {
    if (!tab?.id || args.length === 0) {
        return;
    }

    await credentials.inOrder(tab.id, () => writeSubmitted(tab.id, args));
};

/**
 * Keeps a login until the safe can be asked about it, as one the banner offers to save while the safe is not open.
 * One that is kept already does not get a new lifetime, unless renew is set: its Save button has been pressed, and the
 * unlock may take a while. Another login is not replaced then, as it was submitted later. Returns what is kept.
 */
credentials.holdSubmittedCredentials = async function(tab, args = []) {
    if (!tab?.id) {
        return undefined;
    }

    const [ username, password, url, renew = false ] = args;
    return await credentials.inOrder(tab.id, async () => {
        const current = await readSubmitted(tab.id);
        // The banner shows the username without the spaces around it
        if (current?.username?.trim() !== username || current.password !== password) {
            if (current && renew) {
                return current;
            }

            await writeSubmitted(tab.id, [ true, username, password, url, [], { unchecked: true } ]);
            return await readSubmitted(tab.id);
        }

        const time = renew ? Date.now() : current.time;
        const held = { ...current, awaitingUnlock: false, oldCredentials: [], time, unchecked: true, username };
        await browser.storage.session.set({ [String(tab.id)]: held });
        if (renew) {
            credentials.clearWhenExpired(String(tab.id), time, SUBMITTED_CREDENTIALS_LIFETIME);
        }

        return held;
    });
};

credentials.clearWhenExpired = function(tabId, time, delay) {
    // Not if something else has been submitted in the meantime
    setTimeout(() => credentials.inOrder(tabId, async () => {
        const item = await browser.storage.session.get(tabId);
        if (item[tabId]?.time === time) {
            await browser.storage.session.remove(tabId);
        }
    }), delay);
};

// The timers are lost when a service worker is stopped, while the session storage is kept
credentials.restoreTimers = async function() {
    for (const [ tabId, creds ] of Object.entries(await browser.storage.session.get())) {
        if (creds?.time) {
            credentials.clearWhenExpired(tabId, creds.time,
                Math.max(0, creds.time + SUBMITTED_CREDENTIALS_LIFETIME - Date.now()));
        }
    }
};

/**
 * Looks up a login that was submitted while the safe was not open, now that it is.
 * One that is in the safe already is forgotten, and { saved: true } returned. Otherwise returns it, with the entries
 * found. They are those for the page it was submitted on, never those for the one the tab has got to since.
 * Nothing is returned, and the login is kept, if it cannot be looked up yet.
 */
credentials.checkSubmittedCredentials = async function(tab) {
    const creds = await credentials.getSubmittedCredentials(tab);
    if (!creds?.unchecked || !creds.password || !keepass.isAssociated()) {
        return undefined;
    }

    // Nothing if it failed. Taking that for no entries would save a login a second time.
    const entries = await keepass.findCredentials(tab, [ creds.url ]);

    return await credentials.inOrder(tab.id, async () => {
        // Locked again, or another request has dealt with it
        const current = await readSubmitted(tab.id);
        if (!entries || !keepass.isAssociated() || !current?.unchecked || current.time !== creds.time) {
            return undefined;
        }

        // Without a username it is taken for the only saved login, as when the safe is open
        const username = current.username || (entries.length === 1 ? entries[0].login : '');
        if (entries.some(e => e.login === username && e.password === current.password)) {
            await browser.storage.session.remove(String(tab.id));
            return { saved: true };
        }

        // From here on it is like one submitted with the safe open
        const checked = { ...current, oldCredentials: entries, unchecked: false };
        await browser.storage.session.set({ [String(tab.id)]: checked });
        return { ...checked, isOtherSite: creds.isOtherSite };
    });
};

// True for hosts such as login.example.com and www.example.com
const isSameSite = function(first, second) {
    if (!URL.canParse(first) || !URL.canParse(second)) {
        return false;
    }

    const [ a, b ] = [ first, second ].map(url => new URL(url).hostname);
    if (a === b) {
        return true;
    }

    const isAddress = host => host.startsWith('[') || /^[\d.]+$/.test(host);
    if (isAddress(a) || isAddress(b)) {
        return false;
    }

    const site = (host) => {
        const labels = host.split('.');
        const shared = SHARED_SUFFIXES.find(suffix => host.endsWith('.' + suffix));
        if (shared) {
            return labels.slice(-shared.split('.').length - 1).join('.');
        }

        const isLongSuffix = labels.length > 2 && labels.at(-1).length === 2
            && SECOND_LEVEL_SUFFIXES.includes(labels.at(-2));
        return labels.slice(isLongSuffix ? -3 : -2).join('.');
    };

    return a.includes('.') && site(a) === site(b);
};


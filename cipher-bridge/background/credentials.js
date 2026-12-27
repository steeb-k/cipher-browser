'use strict';

/**
 * @Object credentials
 * Handles credential saving, and storing submitted credentials temporarily to session storage.
 */
const credentials = {};

// Submitted passwords, and those of the entries found for the page, are not kept any longer than this
const SUBMITTED_CREDENTIALS_LIFETIME = 5 * 60 * 1000; // ms

// The usual ones in suffixes like co.uk and com.au, in place of the full list of public suffixes
const SECOND_LEVEL_SUFFIXES = [ 'ac', 'co', 'com', 'edu', 'go', 'gob', 'gouv', 'gov', 'ltd', 'mil', 'ne', 'net',
    'nom', 'or', 'org', 'plc', 'sch' ];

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
    const { awaitingUnlock = false, unchecked = false, database } = state;
    const time = Date.now();
    await browser.storage.session.set({ [String(tabId)]: {
        awaitingUnlock: awaitingUnlock,
        database: database,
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

        await writeSubmitted(tab.id,
            [ true, username, password, url, oldCredentials, { unchecked: state.unchecked } ]);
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
 * One that is in the safe already is forgotten. Otherwise returns it, with the entries found.
 * Nothing is returned, and the login is kept, if it cannot be looked up yet or the tab is on another site.
 */
credentials.checkSubmittedCredentials = async function(tab) {
    const creds = await credentials.getSubmittedCredentials(tab);
    if (!creds?.unchecked || !creds.password || !keepass.isAssociated() || !isSameSite(creds.url, tab.url)) {
        return undefined;
    }

    const entries = await keepass.retrieveCredentials(tab, [ creds.url ]);

    return await credentials.inOrder(tab.id, async () => {
        // Locked again, or another request has dealt with it
        const current = await readSubmitted(tab.id);
        if (!keepass.isAssociated() || !current?.unchecked || current.time !== creds.time) {
            return undefined;
        }

        if (entries.some(e => e.login === creds.username && e.password === creds.password)) {
            await browser.storage.session.remove(String(tab.id));
            return undefined;
        }

        // From here on it is like one submitted with the safe open
        const checked = { ...current, oldCredentials: entries, unchecked: false };
        await browser.storage.session.set({ [String(tab.id)]: checked });
        return checked;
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
        const isLongSuffix = labels.length > 2 && labels.at(-1).length === 2
            && SECOND_LEVEL_SUFFIXES.includes(labels.at(-2));
        return labels.slice(isLongSuffix ? -3 : -2).join('.');
    };

    return a.includes('.') && site(a) === site(b);
};


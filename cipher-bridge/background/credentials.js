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

credentials.clearRedirectCount = async function(tabId) {
    await this.setRedirectCount(tabId, 0);
};

credentials.setRedirectCount = async function(tabId, count) {
    const item = await browser.storage.session.get(String(tabId));
    const creds = item[String(tabId)];
    if (creds) {
        creds.redirectCount = count;
        await browser.storage.session.set({ [String(tabId)]: creds });
    }
};

credentials.getRedirectCount = async function(tabId) {
    if (!tabId) {
        return 0;
    }

    const item = await browser.storage.session.get(String(tabId));
    const creds = item[String(tabId)];
    return creds ? creds.redirectCount : 0;
};

credentials.incrementRedirectCount = async function(tabId) {
    const redirectCount = await credentials.getRedirectCount(tabId);
    await credentials.setRedirectCount(tabId, redirectCount + 1);
};

// Takes a tab ID, or the tab itself when called by a content script's message
credentials.clearSubmittedCredentials = async function(tab) {
    const tabId = tab?.id ?? tab;
    await browser.storage.session.remove(String(tabId));
};

credentials.getSubmittedCredentials = async function(tab) {
    if (!tab?.id) {
        return {};
    }

    const tabId = String(tab.id);
    const creds = (await browser.storage.session.get(tabId))[tabId];

    // The timer does not run while the background script is suspended
    if (creds && Date.now() - creds.time > SUBMITTED_CREDENTIALS_LIFETIME) {
        await credentials.clearSubmittedCredentials(tabId);
        return undefined;
    }

    return creds;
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

    const [ submitted, username, password, url, oldCredentials, state = {} ] = args;
    const { awaitingUnlock = false, unchecked = false, database } = state;
    const time = Date.now();
    await browser.storage.session.set({ [String(tab.id)]: {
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

    credentials.clearWhenExpired(String(tab.id), time, SUBMITTED_CREDENTIALS_LIFETIME);
};

credentials.clearWhenExpired = function(tabId, time, delay) {
    // Not if something else has been submitted in the meantime
    setTimeout(async () => {
        const item = await browser.storage.session.get(tabId);
        if (item[tabId]?.time === time) {
            await credentials.clearSubmittedCredentials(tabId);
        }
    }, delay);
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

    // Locked again, or another request has dealt with it
    const current = await credentials.getSubmittedCredentials(tab);
    if (!keepass.isAssociated() || !current?.unchecked || current.time !== creds.time) {
        return undefined;
    }

    if (entries.some(e => e.login === creds.username && e.password === creds.password)) {
        await credentials.clearSubmittedCredentials(tab);
        return undefined;
    }

    // From here on it is like one submitted with the safe open
    const checked = { ...current, oldCredentials: entries, unchecked: false };
    await browser.storage.session.set({ [String(tab.id)]: checked });
    return checked;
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


'use strict';

/**
 * @Object credentials
 * Handles credential saving, and storing submitted credentials temporarily to session storage.
 */
const credentials = {};

// Submitted passwords, and those of the entries found for the page, are not kept any longer than this
const SUBMITTED_CREDENTIALS_LIFETIME = 5 * 60 * 1000; // ms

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

credentials.setSubmittedCredentials = async function(tab, args = []) {
    if (!tab?.id || args.length === 0) {
        return;
    }

    const [ submitted, username, password, url, oldCredentials ] = args;
    const time = Date.now();
    await browser.storage.session.set({ [String(tab.id)]: {
        oldCredentials: oldCredentials,
        password: password,
        redirectCount: 0,
        submitted: submitted,
        time: time,
        url: url,
        username: username
    } });

    // Not if something else has been submitted in the meantime
    setTimeout(async () => {
        const item = await browser.storage.session.get(String(tab.id));
        if (item[String(tab.id)]?.time === time) {
            await credentials.clearSubmittedCredentials(tab);
        }
    }, SUBMITTED_CREDENTIALS_LIFETIME);
};


'use strict';

const contextMenuItems = [
    { title: tr('contextMenuFillUsernameAndPassword'), action: 'fill_username_password' },
    { title: tr('contextMenuFillPassword'), action: 'fill_password' },
    { title: tr('contextMenuFillTOTP'), action: 'fill_totp' },
    { title: tr('contextMenuFillAttribute'), id: 'fill_attribute', visible: false },
    // Restricted to password fields. The others are fine on any editable
    // element, but this one writes a generated password straight into whatever
    // has focus -- on a plain text field that is silently wrong, and with
    // nothing fillable focused it did nothing at all and looked broken.
    { title: tr('contextMenuGeneratePassword'), action: 'show_password_generator', contexts: [ 'password' ] },
    { title: tr('contextMenuSaveCredentials'), action: 'save_credentials' }
];

const initListeners = async function() {
    /**
     * Detects page redirects and increases the count. Count is reset after a normal navigation event.
     * Form submit is counted as one.
     * @param {object} details
     */
    browser.webNavigation.onCommitted.addListener(async (details) => {
        if (details.transitionQualifiers?.[0] === 'client_redirect' || details.transitionType === 'form_submit') {
            await credentials.incrementRedirectCount(details.tabId);
            return;
        }

        // Clear credentials on reload so a new retrieval can be made
        if (details.transitionType === 'reload') {
            page.clearLogins(details.tabId);
        }

        await credentials.clearRedirectCount(details.tabId);
    });

    // Listen for keyboard shortcuts specified by user
    browser.commands.onCommand.addListener(async (command) => {
        if (contextMenuItems.some(e => e.action === command)
            || command === 'redetect_fields'
            || command === 'choose_credential_fields'
            || command === 'retrieve_credentials_forced'
            || command === 'reopen_database'
            || command === 'lock_database'
            || command === 'reload_extension') {
            const tab = await getCurrentTab();
            if (tab?.id) {
                browser.tabs.sendMessage(tab.id, { action: command });
            }
        }
    });

    browser.contextMenus.onClicked.addListener(async (item, tab) => {
        if (!tab?.id) {
            return;
        }

        if (item?.menuItemId?.startsWith('fill_attribute')) {
            const menuItem = page.attributeMenuItems.find(i => i?.action === item?.menuItemId);
            if (menuItem) {
                browser.tabs.sendMessage(tab.id, {
                    action: 'fill_attribute',
                    args: menuItem?.args
                }, {
                    frameId: item.frameId
                }).catch((err) => {
                    logError(err);
                });
            }

            return;
        }

        browser.tabs.sendMessage(tab.id, {
            action: item.menuItemId
        }, {
            frameId: item.frameId
        }).catch((err) => {
            logError(err);
        });
    });

    // Show getting started page after first install
    browser.runtime.onInstalled.addListener((details) => {
        if (details?.reason === 'install') {
            browser.tabs.create({
                url: 'options/getting_started.html',
            });
        }
    });
};

const initContextMenuItems = async function() {
    page.menuContexts = [ 'editable' ];
    if (page.isFirefox) {
        page.menuContexts.push('password');
    }

    // Create context menu items
    await browser.contextMenus.removeAll();
    for (const item of contextMenuItems) {
        let contexts = item.contexts || page.menuContexts;

        // 'password' is a Firefox-only context type. Chromium rejects the whole
        // create() call rather than ignoring the unknown value, so an item
        // asking for it there would simply never appear. Drop it and settle for
        // any editable field.
        if (!page.isFirefox) {
            contexts = contexts.filter(context => context !== 'password');
            if (contexts.length === 0) {
                contexts = page.menuContexts;
            }
        }

        try {
            await browser.contextMenus.create({
                title: item.title,
                contexts: contexts,
                visible: item.visible,
                id: item.id || item.action
            });
        } catch (e) {
            logError(e);
        }
    }
};

// Resolved when the settings and tabs are known, and connecting has begun
let setReady;
const ready = new Promise(resolve => setReady = resolve);

// Main event listener. It has to be there from the start: a message sent earlier, such as the one from a popup
// that has just started the service worker, would never be answered.
browser.runtime.onMessage.addListener(async (request, sender) => {
    await ready;
    return kpxcEvent.onMessage(request, sender);
});

(async () => {
    try {
        await keepass.migrateKeyRing();
        await page.initBrowser();
        await page.initSettings();
        await page.removeStaleStorage();
        await page.initSitePreferences();
        await credentials.restoreTimers();
        await tabs.initOpenedTabs();
        await tabs.initListeners();
        await initListeners();
        await initContextMenuItems();
        await httpAuth.init();
        const connecting = keepass.reconnect(null, 5000); // 5 second timeout for the first connect
        setReady();
        await connecting;
        await keepass.updateDatabase();
    } catch (e) {
        logError(`init.js failed: ${e}`);
    } finally {
        setReady();
    }
})();

'use strict';

const DEFAULT_BROWSER_GROUP = 'KeePassXC-Browser Passwords';
// Not to flash the message when the safe is open already
const UNLOCK_NOTICE_DELAY = 300; // ms

const kpxcBanner = {};
kpxcBanner.banner = undefined;
kpxcBanner.closing = false;
kpxcBanner.created = false;
kpxcBanner.credentials = {};
// Counts the calls of create, of which the last one is right
kpxcBanner.createCall = 0;
// Closes a banner that holds a login for longer than it may be kept
kpxcBanner.expiry = undefined;
// The Save button of a held login has been pressed, and its save is under way
kpxcBanner.pressed = false;
kpxcBanner.saveAttempt = 0;
kpxcBanner.saving = false;
kpxcBanner.wrapper = undefined;

kpxcBanner.destroy = async function() {
    kpxcBanner.saving = false;
    if (!kpxcBanner.created) {
        return;
    }

    // The buttons stay until the background script has answered. A click must not save the login by then.
    kpxcBanner.closing = true;

    kpxcBanner.credentials = {};
    // A save still waiting for the unlock is given up
    kpxcBanner.saveAttempt++;
    kpxcBanner.pressed = false;
    clearTimeout(kpxcBanner.expiry);

    const dialog = kpxcBanner.shadowSelector('.kpxc-banner-dialog');
    if (dialog) {
        kpxcBanner.banner.removeChild(dialog);
    }

    await sendMessage('remove_credentials_from_tab_information').catch(logError);

    try {
        if (kpxcBanner.wrapper && window.parent.document.body.contains(kpxcBanner.wrapper)) {
            window.parent.document.body.removeChild(kpxcBanner.wrapper);
        } else {
            window.parent.document.body.removeChild(window.parent.document.body.querySelector('#kpxc-banner'));
        }
    } catch(_e) {
        kpxcBanner.wrapper.style.display = 'hidden';
    }

    kpxcBanner.created = false;
    kpxcBanner.closing = false;
};

// Takes the banner off the page without touching what the tab holds on to
kpxcBanner.discard = function() {
    kpxcBanner.credentials = {};
    // A save still waiting for the unlock is given up
    kpxcBanner.saveAttempt++;
    kpxcBanner.saving = false;
    kpxcBanner.pressed = false;
    clearTimeout(kpxcBanner.expiry);
    kpxcBanner.wrapper?.remove();
    kpxcBanner.created = false;
};

kpxcBanner.create = async function(credentials = {}) {
    // The page may stay after a failed login. The next attempt takes the place of the wrong one.
    if (kpxcBanner.created) {
        const { username, password } = kpxcBanner.credentials;
        if (kpxcBanner.saving || kpxcBanner.closing
            || (username === credentials.username.trim() && password === credentials.password)) {
            return;
        }

        kpxcBanner.discard();
    }

    const call = ++kpxcBanner.createCall;
    const connectedDatabase = await sendMessage('get_connected_database');
    const locked = connectedDatabase.identifier === null
        || (!credentials.isChecked && kpxc.databaseState !== DatabaseState.UNLOCKED);
    if (!kpxc.settings.showLoginNotifications || kpxcBanner.created) {
        return;
    }

    // Don't show anything if the site is in the ignore
    if (await kpxc.siteIgnored(IGNORE_NORMAL) || kpxcBanner.isIgnored(credentials.url)) {
        return;
    }

    // Something else has been submitted in the meantime, and is what the tab holds on to
    if (call !== kpxcBanner.createCall) {
        return;
    }

    // Without an open safe it is not known if the login is new, changed or saved. The banner offers to save it all
    // the same, and it is looked up when a safe is open. One that already waits for the unlock keeps its buttons.
    // So does one that was read while the safe was locked, if that has just been opened.
    const held = (locked || credentials.isHeld) && !credentials.awaitingUnlock;
    let keptSince;
    if (held) {
        const kept = await sendMessage('page_hold_submitted',
            [ credentials.username.trim(), credentials.password, credentials.url ]);
        keptSince = kept?.time;
    } else if (!locked) {
        // The entries found are those of this safe
        credentials.database ??= connectedDatabase.hash;
    }

    const bannerPosition = await sendMessage('banner_get_position');
    // Another call may have made one in the meantime
    if (kpxcBanner.created || call !== kpxcBanner.createCall) {
        return;
    }

    credentials.username = credentials.username.trim();
    credentials.held = held;
    kpxcBanner.credentials = credentials;

    const bannerClass =
        bannerPosition === BannerPosition.TOP ? 'kpxc-banner kpxc-banner-on-top' : 'kpxc-banner kpxc-banner-on-bottom';
    const banner = kpxcUI.createElement('div', bannerClass, { 'id': 'kpxc-banner-container' });
    initColorTheme(banner);
    banner.style.zIndex = '2147483646';

    const bannerInfo = kpxcUI.createElement('div', 'banner-info');
    const bannerButtons = kpxcUI.createElement('div', 'banner-buttons');

    const className = getIconClass('kpxc-banner-icon');
    const icon = kpxcUI.createElement('span', className, { 'alt': 'logo' });

    const infoText = kpxcUI.createElement('span', 'banner-info-text', { role: 'status' }, kpxcBanner.question());
    const usernameText = kpxcUI.createElement('span', 'small', {}, tr('popupUsername') + ' ');
    const usernameSpan = kpxcUI.createElement('span', 'small info information-username', {}, credentials.username);

    // A page can submit a login of its own making and then go to another site. The user has to see whose it is.
    const otherHost = kpxcBanner.getOtherHost(credentials.url);

    const newButton = kpxcUI.createElement('button', GREEN_BUTTON, { id: 'kpxc-banner-btn-new' }, tr('popupButtonNew'));
    const updateButton = kpxcUI.createElement(
        'button',
        ORANGE_BUTTON,
        { id: 'kpxc-banner-btn-update' },
        tr('popupButtonUpdate'),
    );
    const saveButton = kpxcUI.createElement(
        'button',
        GREEN_BUTTON,
        { id: 'kpxc-banner-btn-save' },
        tr('optionsButtonSave'),
    );
    const dismissButton = kpxcUI.createElement(
        'button',
        RED_BUTTON,
        { id: 'kpxc-banner-btn-dismiss' },
        tr('popupButtonCancel'),
    );

    const separator = kpxcUI.createElement('div', 'kpxc-separator');
    const ignoreCheckbox = kpxcUI.createElement('input', 'kpxc-checkbox', {
        type: 'checkbox',
        name: 'ignoreCheckbox',
        id: 'kpxc-banner-ignoreCheckbox',
    });
    const checkboxLabel = kpxcUI.createElement(
        'label',
        'kpxc-checkbox-label',
        { for: 'kpxc-banner-ignoreCheckbox' },
        tr('popupButtonIgnore'),
    );

    // No existing credentials to update --> disable Update button
    if (!held && credentials.list.length === 0) {
        updateButton.classList.remove('kpxc-orange-button');
        updateButton.disabled = true;
    }

    newButton.addEventListener('click', function(e) {
        if (!e.isTrusted) {
            return;
        }
        kpxcBanner.saveNewCredentials(credentials);
    });

    updateButton.addEventListener('click', function(e) {
        if (!e.isTrusted) {
            return;
        }
        kpxcBanner.updateCredentials(credentials);
    });

    saveButton.addEventListener('click', function(e) {
        if (!e.isTrusted) {
            return;
        }
        kpxcBanner.saveHeldCredentials(credentials);
    });

    kpxcUI.makeBannerDraggable(banner);

    dismissButton.addEventListener('click', function(e) {
        if (!e.isTrusted) {
            return;
        }

        // If a banner dialog is shown, display the main banner
        const dialog = kpxcBanner.shadowSelector('.kpxc-banner-dialog');
        if (dialog) {
            kpxcBanner.shadowSelector('#kpxc-banner-btn-new').hidden = false;
            kpxcBanner.shadowSelector('#kpxc-banner-btn-update').hidden = false;
            kpxcBanner.shadowSelector('.kpxc-checkbox').disabled = false;
            kpxcBanner.banner.removeChild(dialog);
            dismissButton.textContent = tr('popupButtonCancel');

            // So is a choice made in it that still waits for the unlock
            kpxcBanner.saveAttempt++;
            kpxcBanner.showStatus('');
        } else {
            if (ignoreCheckbox.checked) {
                // The site that the login is for, which the banner names if this is another one
                const url = otherHost ? credentials.url : window.location.href;
                const { host, pathname, protocol } = new URL(url);
                const ignoreUrl = protocol + '//' + host + pathname.slice(0, pathname.lastIndexOf('/') + 1) + '*';
                kpxc.ignoreSite([ ignoreUrl ]);
            }
            kpxcBanner.destroy();
        }
    });

    kpxcBanner.banner = banner;
    bannerInfo.appendMultiple(icon, infoText);
    // Before the username, which the page chooses and could make to look like a site
    if (otherHost) {
        bannerInfo.appendMultiple(
            kpxcUI.createElement('span', 'small', {}, tr('rememberSubmittedOn') + ' '),
            kpxcUI.createElement('span', 'small info information-site', {}, otherHost),
        );
    }
    bannerInfo.appendMultiple(usernameText, usernameSpan);
    bannerButtons.appendMultiple(...(held ? [ saveButton ] : [ newButton, updateButton ]),
        separator, ignoreCheckbox, checkboxLabel, dismissButton);
    banner.appendMultiple(bannerInfo, bannerButtons);

    initColorTheme(banner);

    const styleSheet = createStylesheet('css/banner.css');
    const buttonStyleSheet = createStylesheet('css/button.css');
    const colorStyleSheet = createStylesheet('css/colors.css');

    const wrapper = document.createElement('div');
    wrapper.style.all = 'unset';
    wrapper.style.display = 'none';
    // A list opened under the banner is placed by the banner's height
    kpxcBanner.displayed = new Promise(resolve => styleSheet.addEventListener('load', () => {
        wrapper.style.display = 'block';
        resolve();
    }));
    this.shadowRoot = wrapper.attachShadow({ mode: 'closed' });
    this.shadowRoot.append(colorStyleSheet);
    this.shadowRoot.append(styleSheet);
    this.shadowRoot.append(buttonStyleSheet);
    this.shadowRoot.append(banner);
    kpxcBanner.wrapper = wrapper;

    // Always create the banner to the top document. Useful if we are inside an iframe.
    if (!kpxcBanner.created) {
        window.top.document.body.appendChild(wrapper);
        kpxcUI.observeWrapper(wrapper);
        kpxcBanner.created = true;

        if (held) {
            kpxcBanner.expireAfter(keptSince);
            if (!locked) {
                kpxc.checkSubmittedCredentials().catch(logError);
            }
        }

        // Its buttons do nothing once this frame is gone. The tab holds on to the login for the next page.
        if (window.self !== window.top) {
            window.addEventListener('pagehide', () => {
                clearTimeout(kpxcBanner.expiry);
                wrapper.remove();
                kpxcBanner.created = false;
            }, { once: true });
        }
    }
};

// Closes the banner when the login is no longer kept
kpxcBanner.expireAfter = function(keptSince = Date.now()) {
    const expire = () => {
        // Not in the middle of a save, which finds out for itself
        if (kpxcBanner.pressed) {
            kpxcBanner.expiry = setTimeout(expire, 1000);
        } else {
            kpxcBanner.discard();
        }
    };

    clearTimeout(kpxcBanner.expiry);
    kpxcBanner.expiry = setTimeout(expire, keptSince + SUBMITTED_CREDENTIALS_LIFETIME - Date.now());
};

// The host a login was submitted on, if it is not the one of this page
kpxcBanner.getOtherHost = function(url) {
    const host = URL.canParse(url) ? new URL(url).host : '';
    return host !== window.top.location.host ? host : '';
};

// The page the login was submitted on can be ignored while this one is not
kpxcBanner.isIgnored = function(url) {
    return Boolean(kpxc.settings.sitePreferences?.some(site => site.ignore === IGNORE_NORMAL && siteMatch(site.url, url)));
};

kpxcBanner.question = function() {
    // Writing a safe can take a while, and the question has been answered
    if (kpxcBanner.saving) {
        return tr('rememberSavingNow');
    }

    return tr(kpxcBanner.credentials.held ? 'rememberInfoTextLocked' : 'rememberInfoText');
};

// The login is looked up once the safe is open, and then saved as New or Update would
kpxcBanner.saveHeldCredentials = async function(credentials) {
    kpxcBanner.pressed = true;
    // The login is not to be forgotten during the wait
    sendMessage('page_hold_submitted', [ credentials.username, credentials.password, credentials.url, true ]).then(kept => {
        if (kept && kpxcBanner.created && kpxcBanner.credentials === credentials) {
            kpxcBanner.expireAfter(kept.time);
        }
    }).catch(logError);

    if (!await kpxcBanner.waitForUnlock(credentials)) {
        return;
    }

    try {
        await kpxc.checkSubmittedCredentials({ pressed: true });
    } catch (err) {
        logError(`saveHeldCredentials failed: ${err}`);
        kpxcBanner.keepOpen(tr('rememberErrorCannotSaveCredentials'));
    }
};

// Saves what has just been looked up: an update of a saved login with the same username, or else a new one
kpxcBanner.save = async function() {
    const credentials = kpxcBanner.credentials;
    await kpxcBanner.displayed;
    if (credentials.list.some(c => c.username === credentials.username)) {
        await kpxcBanner.updateCredentials(credentials);
    } else {
        await kpxcBanner.saveNewCredentials(credentials);
    }
};

// Takes the place of the question, or brings it back. The banner has no room for both.
kpxcBanner.showStatus = function(message) {
    const infoText = kpxcBanner.shadowSelector('.banner-info-text');
    if (infoText) {
        infoText.textContent = message || kpxcBanner.question();
    }
};

// The banner is back to its question, or to a list to choose from
kpxcBanner.stopSaving = function() {
    kpxcBanner.saving = false;
    kpxcBanner.showStatus('');
};

// Says why nothing was saved, leaving the banner open for another try
kpxcBanner.keepOpen = function(message) {
    kpxcBanner.saving = false;
    kpxcBanner.pressed = false;
    if (kpxcBanner.created) {
        kpxcBanner.showStatus(message);
    } else {
        kpxcUI.createNotification('error', message);
    }
};

// Saving needs an open safe. As when filling, Cipher is asked to unlock, and the save goes on once it has.
// Returns false if it should not: the safe stayed locked, or the user has clicked again or closed the banner.
kpxcBanner.waitForUnlock = async function(credentials) {
    // Not once more for a click while the login is on its way to Cipher
    if (kpxcBanner.saving || kpxcBanner.closing) {
        return false;
    }

    const attempt = ++kpxcBanner.saveAttempt;
    // A held login is with the tab already, and stays as it is
    if (kpxcBanner.created && !credentials.held) {
        // The tab holds on to the login, in case the page goes away before the safe is open
        await sendMessage('page_set_submitted', [ true, credentials.username, credentials.password,
            credentials.url, credentials.oldCredentials,
            { awaitingUnlock: true, database: credentials.database } ]);
    }

    const notice = setTimeout(() => kpxcBanner.showStatus(tr('rememberWaitingForUnlock')), UNLOCK_NOTICE_DELAY);
    // Fails if the service worker is stopped during the wait
    const unlocked = await sendMessage('wait_for_unlock').catch(() => false);
    clearTimeout(notice);
    if (attempt !== kpxcBanner.saveAttempt) {
        return false;
    }

    if (!unlocked) {
        // It is not waited for when Cipher cannot be reached
        const connected = await sendMessage('is_connected').catch(() => true);
        const { associated, databaseClosed } = await sendMessage('get_status', [ true ]).catch(() => ({})) ?? {};
        if (attempt === kpxcBanner.saveAttempt) {
            const isNotPaired = databaseClosed === false && !associated;
            const reason = isNotPaired ? 'rememberSafeNotPaired' : 'rememberStillLocked';
            kpxcBanner.keepOpen(tr(connected ? reason : 'errorNotConnected'));
        }

        return false;
    }

    const { hash } = await sendMessage('get_connected_database');
    if (attempt !== kpxcBanner.saveAttempt) {
        return false;
    }

    if (credentials.database && hash && credentials.database !== hash) {
        await kpxcBanner.askAgain(credentials);
        return false;
    }

    // Not yet for a held login: it is still to be looked up, and Cancel or another submit can come first
    kpxcBanner.saving = !credentials.held;
    kpxcBanner.showStatus('');
    return true;
};

// The login may have been dealt with on another page before the browser brings this one back
window.addEventListener('pageshow', async (e) => {
    if (e.persisted && kpxcBanner.created && !(await sendMessage('page_get_submitted'))?.submitted) {
        kpxcBanner.destroy();
    }
});

// Another safe was opened than the one the banner was made for: its entries and groups are different ones
kpxcBanner.askAgain = async function(credentials) {
    await kpxcBanner.destroy();
    await sendMessage('page_set_submitted', [ true, credentials.username, credentials.password, credentials.url, [],
        { unchecked: true } ]);
    await kpxc.updateDatabaseState();
    await kpxc.checkSubmittedCredentials();
};

// A page that is left gives up waiting. The next one offers the login again, and it must not be saved by this one
// too if the browser brings it back.
window.addEventListener('pagehide', () => {
    if (!kpxcBanner.saving) {
        kpxcBanner.saveAttempt++;
        kpxcBanner.pressed = false;
        kpxcBanner.showStatus('');
    }
});

kpxcBanner.saveNewCredentials = async function(credentials = {}) {
    const saveToDefaultGroup = async function(creds) {
        const args = [ creds.username, creds.password, creds.url ];
        const res = await sendMessage('add_credentials', args);
        kpxcBanner.verifyResult(res);
    };

    // Before asking for the groups, which a locked safe would not give
    if (!await kpxcBanner.waitForUnlock(credentials)) {
        return;
    }

    const attempt = kpxcBanner.saveAttempt;
    const result = await sendMessage('get_database_groups');
    if (attempt !== kpxcBanner.saveAttempt) {
        kpxcBanner.stopSaving();
        return;
    }

    if (!result || !result.groups) {
        logError('Empty result from get_database_groups');
        await saveToDefaultGroup(credentials);
        return;
    }

    if (!result.defaultGroupAlwaysAsk) {
        if (result.defaultGroup === '' || result.defaultGroup === DEFAULT_BROWSER_GROUP) {
            await saveToDefaultGroup(credentials);
            return;
        } else {
            // A specified group is used
            let gname = '';
            let guuid = '';

            if (result.defaultGroup.toLowerCase() === 'root') {
                result.defaultGroup = '/';
                gname = result.groups[0].name;
                guuid = result.groups[0].uuid;
            } else {
                [ gname, guuid ] = kpxcBanner.getDefaultGroup(result.groups[0].children, result.defaultGroup);
                if (gname === '' && guuid === '') {
                    // Create a new group
                    const newGroup = await sendMessage('create_new_group', [ result.defaultGroup ]);
                    if (newGroup.name && newGroup.uuid) {
                        const res = await sendMessage('add_credentials', [
                            credentials.username,
                            credentials.password,
                            credentials.url,
                            newGroup.name,
                            newGroup.uuid,
                        ]);
                        kpxcBanner.verifyResult(res);
                    } else {
                        kpxcBanner.stopSaving();
                        kpxcUI.createNotification('error', tr('rememberErrorCreatingNewGroup'));
                    }

                    return;
                }
            }

            const res = await sendMessage('add_credentials', [
                credentials.username,
                credentials.password,
                credentials.url,
                gname,
                guuid,
            ]);
            kpxcBanner.verifyResult(res);
            return;
        }
    }

    const addChildren = function(group, parentElement, depth = 0) {
        ++depth;
        const padding = depth * 20;

        for (const child of group.children) {
            const a = createLink(child.name, child.uuid, child.children.length > 0);
            a.setAttribute('id', 'child');
            a.style.paddingLeft = Pixels(padding);

            if (parentElement.getAttribute('id') === 'root') {
                a.setAttribute('id', 'root-child');
            }

            kpxcBanner.shadowSelector('ul#list').appendChild(a);
            addChildren(child, a, depth);
        }
    };

    const createLink = function(group, groupUuid, hasChildren) {
        const a = kpxcUI.createElement('a', 'list-group-item', { 'href': '#' }, group);
        a.addEventListener('click', async function(e) {
            e.preventDefault();
            if (!e.isTrusted) {
                return;
            }

            if (!await kpxcBanner.waitForUnlock(credentials)) {
                return;
            }

            const res = await sendMessage('add_credentials', [
                credentials.username,
                credentials.password,
                credentials.url,
                group,
                groupUuid,
            ]);
            kpxcBanner.verifyResult(res);
        });

        if (hasChildren) {
            a.textContent = '\u25BE ' + group;
        }
        return a;
    };

    kpxcBanner.stopSaving();
    kpxcBanner.createGroupDialog();

    // Create the link list for group selection
    for (const g of result.groups) {
        const a = createLink(g.name, g.uuid, g.children.length > 0);
        a.setAttribute('id', 'root');

        kpxcBanner.shadowSelector('ul#list').appendChild(a);
        addChildren(g, a);
    }

    kpxcBanner.shadowSelector('.kpxc-banner-dialog').style.display = 'block';
};

kpxcBanner.updateCredentials = async function(credentials = {}) {
    //  Only one entry which could be updated
    if (credentials.list?.length === 1) {
        // Use the current username if it's empty
        credentials.username ??= credentials.list[0].login;

        if (!await kpxcBanner.waitForUnlock(credentials)) {
            return;
        }

        const res = await sendMessage('update_credentials', [
            credentials.list[0].uuid,
            credentials.username,
            credentials.password,
            credentials.url,
        ]);
        kpxcBanner.verifyResult(res);
    } else {
        await kpxcBanner.createCredentialDialog();
        kpxcBanner.shadowSelector('#kpxc-banner-btn-dismiss').textContent = tr('popupButtonBack');
        kpxcBanner.shadowSelector('.kpxc-banner-dialog .username-new .strong').textContent = credentials.username;
        kpxcBanner.shadowSelector('.kpxc-banner-dialog .username-exists .strong').textContent = credentials.username;

        if (credentials.usernameExists) {
            kpxcBanner.shadowSelector('.kpxc-banner-dialog .username-new').style.display = 'none';
            kpxcBanner.shadowSelector('.kpxc-banner-dialog .username-exists').style.display = 'block';
        } else {
            kpxcBanner.shadowSelector('.kpxc-banner-dialog .username-new').style.display = 'block';
            kpxcBanner.shadowSelector('.kpxc-banner-dialog .username-exists').style.display = 'none';
        }

        for (const [ i, cred ] of credentials.list.entries()) {
            const a = kpxcUI.createElement(
                'a',
                'list-group-item',
                { href: '#', entryId: i },
                `${cred.login} (${cred.name})`,
            );
            a.addEventListener('click', async function(e) {
                e.preventDefault();
                if (!e.isTrusted) {
                    return;
                }

                const entryId = e.target.getAttribute('entryId');

                // Use the current username if it's empty
                if (!credentials.username) {
                    credentials.username = cred.login;
                }

                let url = credentials.url;
                url = (url.length > 50) ? url.substring(0, 50) + '...' : url;

                if (!await kpxcBanner.waitForUnlock(credentials)) {
                    return;
                }

                const attempt = kpxcBanner.saveAttempt;
                // Check if the password has changed for the updated credentials
                browser.runtime.sendMessage({
                    action: 'retrieve_credentials',
                    args: [ url, '', true ] // Sets triggerUnlock to true
                }).then(async creds => {
                    // The user has gone back in the meantime
                    if (attempt !== kpxcBanner.saveAttempt) {
                        kpxcBanner.stopSaving();
                        return;
                    }

                    // Nothing comes back for a safe that has just been locked, or a tab that is not in view
                    if (!creds?.length) {
                        kpxcBanner.keepOpen(tr('rememberErrorCannotSaveCredentials'));
                        return;
                    }

                    if (creds.length !== credentials.list.length) {
                        kpxcBanner.verifyResult('error');
                        return;
                    }

                    const res = await sendMessage('update_credentials', [
                        credentials.list[entryId].uuid,
                        credentials.username,
                        credentials.password,
                        credentials.url,
                    ]);
                    kpxcBanner.verifyResult(res);
                });
            });

            if (credentials.usernameExists && credentials.username === cred.login) {
                a.style.fontWeight = 'bold';
            }

            kpxcBanner.shadowSelector('ul#list').appendChild(a);
        }

        kpxcBanner.shadowSelector('.kpxc-banner-dialog').style.display = 'block';
    }
};

kpxcBanner.verifyResult = async function(code) {
    // Locked again, or gone, between the unlock and the save
    if (code === CreationError.LOCKED) {
        kpxcBanner.keepOpen(tr('rememberStillLocked'));
        return;
    }

    // Nothing is left to hold on to, and the reload below must not offer it again
    await sendMessage('page_clear_submitted');

    if (code === CreationError.GENERAL) {
        kpxcUI.createNotification('error', tr('rememberErrorCannotSaveCredentials'));
    } else if (code === CreationError.REFERENCES) {
        kpxcUI.createNotification('error', tr('errorMessageCannotUseReferences'));
    } else if (code === CreationError.CREATED) {
        kpxcUI.createNotification(
            'success',
            tr('rememberCredentialsSaved', kpxcBanner.credentials.username || tr('rememberEmptyUsername')),
        );
        await kpxc.retrieveCredentials(true); // Forced reload
    } else if (code === CreationError.UPDATED) {
        kpxcUI.createNotification(
            'success',
            tr('rememberCredentialsUpdated', kpxcBanner.credentials.username || tr('rememberEmptyUsername')),
        );
        await kpxc.retrieveCredentials(true); // Forced reload
    } else if (code === CreationError.CANCELED) {
        kpxcUI.createNotification('warning', tr('rememberCredentialsNotSaved'));
    } else {
        kpxcUI.createNotification('error', tr('rememberErrorDatabaseClosed'));
    }
    kpxcBanner.destroy();
};

// Traverse the groups and ensure all paths are found
kpxcBanner.getDefaultGroup = function(groups, defaultGroup) {
    const getGroup = function(group, splitted, depth = -1) {
        ++depth;
        for (const g of group) {
            if (g.name === splitted[depth]) {
                if (splitted.length === (depth + 1)) {
                    return [ g.name, g.uuid ];
                }
                return getGroup(g.children, splitted, depth);
            }
        }
        return [ '', '' ];
    };

    const splitted = defaultGroup.split('/');
    return getGroup(groups, splitted);
};

kpxcBanner.createCredentialDialog = async function() {
    kpxcBanner.shadowSelector('#kpxc-banner-btn-new').hidden = true;
    kpxcBanner.shadowSelector('#kpxc-banner-btn-update').hidden = true;
    kpxcBanner.shadowSelector('.kpxc-checkbox').disabled = true;

    const connectedDatabase = await sendMessage('get_connected_database');
    const databaseName = connectedDatabase.count > 0 ? connectedDatabase.identifier : '';

    const dialog = kpxcUI.createElement('div', 'kpxc-banner-dialog kpxc-banner-dialog-top');
    const databaseText = kpxcUI.createElement('p');
    const spanDatabaseText = kpxcUI.createElement('span', '', {}, tr('rememberSaving'));
    const usernameNew = kpxcUI.createElement('p', 'username-new');
    const usernameExists = kpxcUI.createElement('p', 'username-exists');
    const chooseCreds = kpxcUI.createElement('p', '', {}, tr('rememberChooseCredentials'));
    const list = kpxcUI.createElement('ul', 'list-group', { 'id': 'list' });
    const spanNewUsername = kpxcUI.createElement('span', '', {}, tr('rememberNewUsername'));
    const spanUsernameExists = kpxcUI.createElement('span', '', {}, tr('rememberUsernameExists'));

    setDialogPosition(dialog);
    databaseText.appendChild(spanDatabaseText);

    const spanName = kpxcUI.createElement('span', 'strong', {}, databaseName);
    databaseText.append(spanName);

    usernameNew.appendChild(spanNewUsername);
    usernameExists.appendChild(spanUsernameExists);
    usernameNew.append(kpxcUI.createElement('span', 'strong'));
    usernameExists.append(kpxcUI.createElement('span', 'strong'));
    dialog.appendMultiple(databaseText, usernameNew, usernameExists, chooseCreds, list);
    initColorTheme(dialog);
    kpxcBanner.banner.appendChild(dialog);
};

kpxcBanner.createGroupDialog = function() {
    kpxcBanner.shadowSelector('#kpxc-banner-btn-new').hidden = true;
    kpxcBanner.shadowSelector('#kpxc-banner-btn-update').hidden = true;
    kpxcBanner.shadowSelector('.kpxc-checkbox').disabled = true;

    const dialog = kpxcUI.createElement('div', 'kpxc-banner-dialog');
    const chooseGroup = kpxcUI.createElement('p', '', {}, tr('rememberChooseGroup'));
    const list = kpxcUI.createElement('ul', 'list-group', { 'id': 'list' });

    setDialogPosition(dialog);
    dialog.appendMultiple(chooseGroup, list);
    kpxcBanner.banner.appendChild(dialog);
};

const setDialogPosition = function(dialog) {
    if (!dialog) {
        return;
    }

    if (kpxcBanner.banner.classList.contains('kpxc-banner-on-bottom')) {
        dialog.style.bottom = Pixels(kpxcBanner.banner.offsetHeight);
        dialog.classList.remove('kpxc-banner-dialog-top');
        dialog.classList.add('kpxc-banner-dialog-bottom');
    } else {
        dialog.style.top = Pixels(kpxcBanner.banner.offsetHeight);
        dialog.classList.remove('kpxc-banner-dialog-bottom');
        dialog.classList.add('kpxc-banner-dialog-top');
    }

    dialog.style.right = Pixels(0);
};

'use strict';

const keepass = {};
keepass.associated = { 'value': false, 'hash': null };
keepass.featuresList = {
    downloadFaviconAfterSave: false,
    newTotp: false,
    passwordGenerator: false,
    passkeys: false,
    passkeysDefaultGroup: false
};
keepass.cacheTimeout = 30 * 1000; // Milliseconds
keepass.clientID = '';
keepass.currentKeePassXC = '';
keepass.databaseHash = '';
keepass.isAssociating = false;
keepass.isPreparingAssociation = false;
keepass.isConnected = false;
keepass.isDatabaseClosed = true;
keepass.isEncryptionKeyUnrecognized = false;
keepass.isKeePassXCAvailable = false;
keepass.isQuietAttempt = false;
keepass.keyPair = { publicKey: null, secretKey: null };
keepass.previousDatabaseHash = '';
keepass.pendingKeyExchange = null;
keepass.pendingReconnect = null;
keepass.lastConnectAttempt = 0;
keepass.pageReconnectTimer = null;
// Tabs beside the active one that a page attempt was put off for. The next connection is announced to them too.
keepass.waitingTabs = new Set();
keepass.reconnectDelay = 0;
keepass.reconnectNotBefore = 0;
keepass.requiredKeePassXC = '2.6.0';
keepass.serverPublicKey = '';
keepass.unlockWaiters = new Set();

const DEFAULT_FETCH_TIMEOUT = 5000; // ms
const MAX_RELATED_ORIGIN_LABELS = 300;
// Least time between an attempt and the next one that a page asks for. Long enough that browsing without Cipher starts
// the proxy a few times a minute at most, short enough that a page loaded after starting Cipher finds it.
const PAGE_RECONNECT_GAP = 15 * 1000; // ms
// Nobody is waiting, and starting the proxy can take a while on a busy machine. A proxy that ends is noticed at once.
const PAGE_CONNECT_TIMEOUT = 5000; // ms
const RECONNECT_FIRST_DELAY = 1000; // ms
const RECONNECT_MAX_DELAY = 30 * 1000; // ms
const UNLOCK_WAIT_TIMEOUT = 2 * 60 * 1000; // ms
const GENERATE_PASSWORD_TIMEOUT = 5000; // ms

const kpActions = {
    SET_LOGIN: 'set-login',
    GET_LOGINS: 'get-logins',
    GENERATE_PASSWORD: 'generate-password',
    ASSOCIATE: 'associate',
    TEST_ASSOCIATE: 'test-associate',
    GET_DATABASE_HASH: 'get-databasehash',
    CHANGE_PUBLIC_KEYS: 'change-public-keys',
    LOCK_DATABASE: 'lock-database',
    DATABASE_LOCKED: 'database-locked',
    DATABASE_UNLOCKED: 'database-unlocked',
    GET_DATABASE_GROUPS: 'get-database-groups',
    CREATE_NEW_GROUP: 'create-new-group',
    GET_TOTP: 'get-totp',
    PASSKEYS_REGISTER: 'passkeys-register',
    PASSKEYS_GET: 'passkeys-get',
    // Cipher's own, not part of the protocol upstream: an unsolicited signal
    // sent when the icon colour is changed in the application's settings.
    ICON_COLOR: 'icon-color'
};

browser.storage.local.get({ 'keyRing': {} }).then((item) => {
    keepass.keyRing = item.keyRing;
});

//--------------------------------------------------------------------------
// Commands
//--------------------------------------------------------------------------

keepass.addCredentials = async function(tab, args = []) {
    const [ username, password, url, group, groupUuid ] = args;
    return keepass.updateCredentials(tab, [ null, username, password, url, group, groupUuid ]);
};

keepass.updateCredentials = async function(tab, args = []) {
    try {
        const [ entryId, username, password, url, group, groupUuid ] = args;

        if (containsPlaceholder(username) || containsPlaceholder(password) || containsPlaceholder(url)) {
            logError('References are not allowed in username, password or URL');
            return CreationError.REFERENCES;
        }

        await keepass.autoReconnect(tab, true);
        const taResponse = await keepass.testAssociation(tab);
        if (!taResponse) {
            // The caller keeps the login and lets the user try again
            browserAction.showDefault(tab);
            return CreationError.LOCKED;
        }

        const kpAction = kpActions.SET_LOGIN;
        const [ dbid ] = keepass.getCryptoKey();
        const nonce = keepassClient.getNonce();

        const messageData = {
            action: kpAction,
            id: dbid,
            login: username,
            password: password,
            url: url,
            submitUrl: url
        };

        if (entryId) {
            messageData.uuid = entryId;
        }

        if (!entryId && page.settings.downloadFaviconAfterSave) {
            messageData.downloadFavicon = 'true';
        }

        if (group && groupUuid) {
            messageData.group = group;
            messageData.groupUuid = groupUuid;
        }

        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce);
        if (response) {
            // KeePassXC versions lower than 2.5.0 will have an empty parsed.error
            let successMessage = response.error;
            if (response.error === 'success' || response.error === '') {
                // Cipher's own: the entry has been deleted since it was offered, and stays that way
                const isUpdated = entryId && response.savedAsNew !== 'true';
                successMessage = isUpdated ? CreationError.UPDATED : CreationError.CREATED;
                // Not left to the page, which may be gone by now: the next one would offer the login again
                await credentials.clearSubmittedCredentials(tab);
            }

            return successMessage;
        } else {
            return CreationError.GENERAL;
        }
    } catch (err) {
        logError(`updateCredentials failed: ${err}`);
        return [];
    }
};

// Resolves with true when a safe is open and paired, after asking Cipher to unlock if it is locked. Cipher
// does not say when the user declines, so that ends in the timeout.
keepass.waitForUnlock = async function(tab) {
    // Listening from before the request, so that an unlock right after it is not missed
    let waiter;
    const unlocked = new Promise((resolve) => {
        const timeout = setTimeout(() => waiter.settle(false), UNLOCK_WAIT_TIMEOUT);
        waiter = {
            waiting: false,
            settle: (result) => {
                clearTimeout(timeout);
                keepass.unlockWaiters.delete(waiter);
                resolve(result);
            }
        };
        keepass.unlockWaiters.add(waiter);
    });

    try {
        await keepass.autoReconnect(tab, true);
        if (await keepass.testAssociation(tab, [ false, true ])) {
            waiter.settle(true);
        } else if (!keepass.isConnected || !keepass.isDatabaseClosed) {
            waiter.settle(false);
        }
    } catch (err) {
        logError(`waitForUnlock failed: ${err}`);
        waiter.settle(false);
    }

    waiter.waiting = true;
    return unlocked;
};

// With onlyWaiting, those still checking are left alone: they may be about to connect again
keepass.settleUnlockWaiters = function(result, onlyWaiting = false) {
    for (const waiter of [ ...keepass.unlockWaiters ]) {
        if (!onlyWaiting || waiter.waiting) {
            waiter.settle(result);
        }
    }
};

keepass.retrieveCredentials = async function(tab, args = []) {
    return await keepass.findCredentials(tab, args) ?? [];
};

// Returns nothing if Cipher could not be asked, which does not mean that there are no entries
keepass.findCredentials = async function(tab, args = []) {
    try {
        const [ url, submiturl, triggerUnlock = false, httpAuth = false ] = args;
        const taResponse = await keepass.testAssociation(tab, [ false, triggerUnlock ]);
        if (!taResponse) {
            browserAction.showDefault(tab);
            return undefined;
        }

        keepass.clearErrorMessage(tab);

        if (!keepass.isConnected) {
            return undefined;
        }

        let entries = [];
        const kpAction = kpActions.GET_LOGINS;
        const nonce = keepassClient.getNonce();
        const [ dbid ] = keepass.getCryptoKey();

        const messageData = {
            action: kpAction,
            id: dbid,
            url: url,
            keys: keepass.getCryptoKeys()
        };

        if (submiturl) {
            messageData.submitUrl = submiturl;
        }

        if (httpAuth) {
            messageData.httpAuth = 'true';
        }

        let errorCode;
        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce, false, false, undefined,
            code => errorCode = code);
        if (response) {
            entries = removeDuplicateEntries(response.entries);
            keepass.updateLastUsed(keepass.databaseHash);

            if (entries.length === 0) {
                // Questionmark-icon is not triggered, so we have to trigger for the normal symbol
                browserAction.showDefault(tab);
            }

            logDebug(`Found ${entries.length} entries for url ${url}`);
            return entries;
        }

        browserAction.showDefault(tab);
        return Number(errorCode) === kpErrors.NO_LOGINS_FOUND ? [] : undefined;
    } catch (err) {
        logError(`retrieveCredentials failed: ${err}`);
        return undefined;
    }
};

keepass.generatePassword = async function(tab) {
    if (!keepass.isConnected && !await keepass.autoReconnect(tab, true)) {
        return undefined;
    }

    try {
        const taResponse = await keepass.testAssociation(tab);
        if (!taResponse) {
            browserAction.showDefault(tab);
            return '';
        }

        if (!keepass.featuresList.passwordGenerator) {
            return '';
        }

        let password;
        const kpAction = kpActions.GENERATE_PASSWORD;
        const nonce = keepassClient.getNonce();

        const messageData = {
            action: kpAction,
            nonce: nonce,
            clientID: keepass.clientID,
            requestID: keepassClient.getRequestId()
        };

        // The proxy does not notice that Cipher has quit before it is sent something, so no answer may ever come
        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce, true, false,
            GENERATE_PASSWORD_TIMEOUT);
        if (response) {
            password = response.entries ?? response.password;
            keepass.updateLastUsed(keepass.databaseHash);
        } else {
            logError('generatePassword rejected');
            // Tells a Cipher that has quit from one that did not answer
            if (keepass.isConnected && !keepass.isKeePassXCAvailable) {
                await keepass.reconnect(tab);
            }
        }

        return password;
    } catch (err) {
        logError(`generatePassword failed: ${err}`);
        return undefined;
    }
};

// What browser this is, if it says so itself. The user agent string is not used: it says much more, and many
// browsers copy each other's.
keepass.getBrowserName = async function() {
    try {
        // Firefox and the browsers built on it
        if (browser.runtime?.getBrowserInfo) {
            const info = await browser.runtime.getBrowserInfo();
            return info?.name || undefined;
        }

        // Chromium ones. Their brands are mixed with made-up ones, and most also claim to be Chromium and some
        // to be Chrome, so the most telling one that is known wins.
        const brands = navigator.userAgentData?.brands?.map(item => item.brand) ?? [];
        const known = [
            [ 'Microsoft Edge', 'Edge' ],
            [ 'Brave', 'Brave' ],
            [ 'Vivaldi', 'Vivaldi' ],
            [ 'Opera', 'Opera' ],
            [ 'Google Chrome', 'Chrome' ],
            [ 'Chromium', 'Chromium' ]
        ];
        return known.find(([ brand ]) => brands.includes(brand))?.[1];
    } catch (err) {
        logError(`Cannot tell the browser's name: ${err}`);
        return undefined;
    }
};

keepass.associate = async function(tab) {
    if (keepass.isAssociated()) {
        return AssociatedAction.ASSOCIATED;
    }

    // The user is already being asked, or is about to be. A second click would have Cipher ask again after the
    // first question was answered.
    if (keepass.isAssociating || keepass.isPreparingAssociation) {
        return AssociatedAction.NOT_ASSOCIATED;
    }

    keepass.isPreparingAssociation = true;
    try {
        await keepass.getDatabaseHash(tab);
        if (keepass.isDatabaseClosed || !keepass.isKeePassXCAvailable) {
            return AssociatedAction.NOT_ASSOCIATED;
        }

        keepass.clearErrorMessage(tab);

        const kpAction = kpActions.ASSOCIATE;
        const key = nacl.util.encodeBase64(keepass.keyPair.publicKey);
        const nonce = keepassClient.getNonce();
        const idKeyPair = nacl.box.keyPair();
        const idKey = nacl.util.encodeBase64(idKeyPair.publicKey);

        const messageData = {
            action: kpAction,
            key: key,
            idKey: idKey
        };

        keepass.isAssociating = true;

        // Cipher's own, which KeePassXC ignores: names the browser in Cipher's question and list
        const browserName = await keepass.getBrowserName();
        if (browserName) {
            messageData.browserName = browserName;
        }

        // Cipher's own: it is not asking the user for a while, and says so
        let isRefusedForNow = false;
        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce, false, true,
            undefined, (code, reason) => isRefusedForNow = reason === 'too-many-requests');
        if (response) {
            // Under the database that was asked about. Another one may have become the current one meanwhile, and
            // its own key must not be lost.
            keepass.saveKey(response.hash || keepass.databaseHash, response.id, idKey);
            keepass.isEncryptionKeyUnrecognized = false;
            keepass.associated.value = true;
            keepass.associated.hash = response.hash || 0;

            // Pages have to look again, as after an unlock. The popup cannot tell them, because
            // it is closed as soon as the application's window takes the focus.
            page.clearAllLogins();
            browserAction.showDefault(tab);
            keepass.updateDatabaseHashToContent();
            return AssociatedAction.NEW_ASSOCIATION;
        }

        if (isRefusedForNow) {
            keepass.handleError(tab, kpErrors.ACTION_CANCELLED_OR_DENIED, tr('errorMessageTooManyRequests'));
            return AssociatedAction.REFUSED_FOR_NOW;
        }

        keepass.handleError(tab, kpErrors.ASSOCIATION_FAILED);
        return AssociatedAction.NOT_ASSOCIATED;
    } catch (err) {
        logError(`associate failed: ${err}`);
    } finally {
        keepass.isAssociating = false;
        keepass.isPreparingAssociation = false;
    }

    return AssociatedAction.NOT_ASSOCIATED;
};

keepass.testAssociation = async function(tab, args = []) {
    // Cipher may have been started or restarted since the last request
    await keepass.autoReconnect(tab);
    const port = keepassClient.nativePort;
    if (await keepass.checkAssociation(tab, args)) {
        return true;
    }

    // A connection that Cipher has closed is only noticed when something is sent down it. Another request
    // may have replaced it already.
    const reconnected = await keepass.autoReconnect(tab);
    const replaced = port && keepassClient.nativePort && port !== keepassClient.nativePort;
    return reconnected || replaced ? keepass.checkAssociation(tab, args) : false;
};

keepass.checkAssociation = async function(tab, args = []) {
    keepass.clearErrorMessage(tab);

    try {
        const [ enableTimeout = false, triggerUnlock = false ] = args;
        const dbHash = await keepass.getDatabaseHash(tab, [ enableTimeout, triggerUnlock ]);
        if (!dbHash) {
            return false;
        }

        if (keepass.isDatabaseClosed || !keepass.isKeePassXCAvailable) {
            return false;
        }

        if (!keepass.serverPublicKey) {
            if (tab && tabs.getTabFromId(tab.id)) {
                keepass.handleError(tab, kpErrors.PUBLIC_KEY_NOT_FOUND);
            }
            return false;
        }

        const kpAction = kpActions.TEST_ASSOCIATE;
        const nonce = keepassClient.getNonce();
        const [ dbid, dbkey ] = keepass.getCryptoKey();

        if (dbkey === null || dbid === null) {
            if (tab && tabs.getTabFromId(tab.id)) {
                keepass.handleError(tab, kpErrors.NO_SAVED_DATABASES_FOUND);
            }
            return false;
        }

        const messageData = {
            action: kpAction,
            id: dbid,
            key: dbkey
        };

        let errorCode = null;
        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce, enableTimeout, false,
            undefined, code => errorCode = Number(code));
        if (!response) {
            // Refused, and not just unanswered: access was taken away in the application. Without this the popup
            // offers no way to connect again, and a request for it does nothing. The error is already shown.
            if (errorCode === kpErrors.ASSOCIATION_FAILED || errorCode === kpErrors.ENCRYPTION_KEY_UNRECOGNIZED) {
                keepass.isEncryptionKeyUnrecognized = true;
                keepass.associated.value = false;
                keepass.associated.hash = null;
            }

            return false;
        }

        if (!keepass.isAssociated()) {
            keepass.handleError(tab, kpErrors.ASSOCIATION_FAILED);
        } else {
            keepass.isEncryptionKeyUnrecognized = false;
            keepass.clearErrorMessage(tab);
        }

        return keepass.isAssociated();
    } catch (err) {
        logError(`testAssociation failed: ${err}`);
        return false;
    }
};

keepass.getDatabaseHash = async function(tab, args = []) {
    // Wait while the keys are being replaced. No await without need: an exchange could begin during it.
    while (keepass.pendingKeyExchange) {
        await keepass.pendingKeyExchange;
    }

    if (!keepass.isConnected) {
        keepass.handleError(tab, kpErrors.TIMEOUT_OR_NOT_CONNECTED);
        return '';
    }

    if (!keepass.serverPublicKey) {
        keepass.changePublicKeys(tab);
    }

    const [ enableTimeout = false, triggerUnlock = false ] = args;
    const kpAction = kpActions.GET_DATABASE_HASH;
    const [ nonce, incrementedNonce ] = keepassClient.getNonces();

    const messageData = {
        action: kpAction,
        connectedKeys: Object.keys(keepass.keyRing) // This will be removed in the future
    };

    const encrypted = keepassClient.encrypt(messageData, nonce);
    if (encrypted.length <= 0) {
        keepass.handleError(tab, kpErrors.PUBLIC_KEY_NOT_FOUND);
        keepass.updateDatabaseHashToContent();
        return keepass.databaseHash;
    }

    try {
        const request = keepassClient.buildRequest(
            kpAction,
            keepassClient.encrypt(messageData, nonce),
            nonce,
            keepass.clientID,
            triggerUnlock,
        );
        const port = keepassClient.nativePort;
        const response = await keepassClient.sendNativeMessage(request, enableTimeout);

        // A failure on a connection that has been replaced says nothing about the new one
        if (port && keepassClient.nativePort && port !== keepassClient.nativePort) {
            return '';
        }

        if (response.message && response.nonce) {
            const res = keepassClient.decrypt(response.message, response.nonce);
            if (!res) {
                keepass.handleError(tab, kpErrors.CANNOT_DECRYPT_MESSAGE);
                return '';
            }

            const message = nacl.util.encodeUTF8(res);
            const parsed = JSON.parse(message);
            if (keepassClient.verifyDatabaseResponse(parsed, incrementedNonce) && parsed.hash) {
                const oldDatabaseHash = keepass.databaseHash;
                keepass.setcurrentKeePassXCVersion(parsed.version);
                keepass.databaseHash = parsed.hash || '';

                if (oldDatabaseHash && oldDatabaseHash !== keepass.databaseHash) {
                    keepass.associated.value = false;
                    keepass.associated.hash = null;
                }

                keepass.isDatabaseClosed = false;
                keepass.isKeePassXCAvailable = true;

                // Update the databaseHash from legacy hash
                if (parsed.oldHash) {
                    keepass.updateDatabaseHash(parsed.oldHash, parsed.hash);
                }

                return parsed.hash;
            } else if (keepassClient.isErrorResponse(parsed)) {
                keepass.databaseHash = '';
                keepass.isDatabaseClosed = true;
                keepass.handleError(tab, kpErrors.DATABASE_NOT_OPENED);
                return keepass.databaseHash;
            }

            return keepass.databaseHash;
        }

        // Nothing else is answered while the user is being asked about a pairing. That is no lost connection,
        // and the reply to the pairing would be refused without the hash.
        if (keepass.isAssociating && keepass.isConnected && response.errorCode === kpErrors.TIMEOUT_OR_NOT_CONNECTED) {
            keepass.isKeePassXCAvailable = true;
            return keepass.databaseHash;
        }

        keepass.databaseHash = '';
        keepass.isDatabaseClosed = true;
        if ((response.message && response.message === '') || response.errorCode === kpErrors.TIMEOUT_OR_NOT_CONNECTED) {
            keepass.isKeePassXCAvailable = false;
            keepass.isConnected = false;
            keepass.handleError(tab, kpErrors.TIMEOUT_OR_NOT_CONNECTED);
        } else {
            keepass.handleError(tab, response.errorCode, response.error);
        }
        return keepass.databaseHash;
    } catch (err) {
        logError(`getDatabaseHash failed: ${err}`);
        return keepass.databaseHash;
    }
};

keepass.changePublicKeys = async function(tab, enableTimeout = false, connectionTimeout) {
    if (!keepass.isConnected) {
        keepass.handleError(tab, kpErrors.TIMEOUT_OR_NOT_CONNECTED);
        return false;
    }

    const kpAction = kpActions.CHANGE_PUBLIC_KEYS;
    const key = nacl.util.encodeBase64(keepass.keyPair.publicKey);
    const [ nonce, incrementedNonce ] = keepassClient.getNonces();
    keepass.clientID = nacl.util.encodeBase64(nacl.randomBytes(keepassClient.keySize));

    const request = {
        action: kpAction,
        publicKey: key,
        nonce: nonce,
        clientID: keepass.clientID
    };

    try {
        const response = await keepassClient.sendNativeMessage(request, enableTimeout, connectionTimeout);
        keepass.setcurrentKeePassXCVersion(response.version);
        keepass.updateFeaturesList(response.version);

        if (!keepassClient.verifyKeyResponse(response, key, incrementedNonce)) {
            if (tab && tabs.getTabFromId(tab.id)) {
                const notConnected = response.errorCode === kpErrors.TIMEOUT_OR_NOT_CONNECTED;
                keepass.handleError(tab, notConnected ? kpErrors.TIMEOUT_OR_NOT_CONNECTED : kpErrors.KEY_CHANGE_FAILED);
            }

            if (!keepass.isQuietAttempt) {
                keepass.updateDatabaseHashToContent();
            }

            return false;
        }

        keepass.isKeePassXCAvailable = true;

        // Absent when talking to anything but Cipher, which leaves the stored
        // colour alone rather than resetting it.
        if (response.iconColor) {
            await keepass.setIconColor(response.iconColor);
        }

        console.log(`${EXTENSION_NAME}: Server public key: ${nacl.util.encodeBase64(keepass.serverPublicKey)}`);
        return true;
    } catch (err) {
        logError(`changePublicKeys failed: ${err}`);
        return false;
    }
};

keepass.lockDatabase = async function(tab) {
    if (!keepass.isConnected) {
        keepass.handleError(tab, kpErrors.TIMEOUT_OR_NOT_CONNECTED);
        return false;
    }

    const kpAction = kpActions.LOCK_DATABASE;
    const nonce = keepassClient.getNonce();

    const messageData = {
        action: kpAction
    };

    try {
        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce);
        if (response) {
            keepass.isDatabaseClosed = true;
            keepass.updateDatabase();

            // Display error message in the popup
            keepass.handleError(tab, kpErrors.DATABASE_NOT_OPENED);
            return true;
        } else {
            keepass.isDatabaseClosed = true;
        }

        return false;
    } catch (err) {
        logError(`ockDatabase failed: ${err}`);
        return false;
    }
};

keepass.getDatabaseGroups = async function(tab) {
    try {
        await keepass.autoReconnect(tab, true);
        const taResponse = await keepass.testAssociation(tab, [ false ]);
        if (!taResponse) {
            browserAction.showDefault(tab);
            return [];
        }

        keepass.clearErrorMessage(tab);

        if (!keepass.isConnected) {
            return [];
        }

        let groups = [];
        const kpAction = kpActions.GET_DATABASE_GROUPS;
        const nonce = keepassClient.getNonce();

        const messageData = {
            action: kpAction
        };

        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce);
        if (response) {
            groups = response.groups;
            groups.defaultGroup = page.settings.defaultGroup;
            groups.defaultGroupAlwaysAsk = page.settings.defaultGroupAlwaysAsk;
            keepass.updateLastUsed(keepass.databaseHash);
            return groups;
        }

        browserAction.showDefault(tab);
        return [];
    } catch (err) {
        logError(`getDatabaseGroups failed: ${err}`);
        return [];
    }
};

keepass.createNewGroup = async function(tab, args = []) {
    try {
        const [ groupName ] = args;
        await keepass.autoReconnect(tab, true);
        const taResponse = await keepass.testAssociation(tab, [ false ]);
        if (!taResponse) {
            browserAction.showDefault(tab);
            return [];
        }

        keepass.clearErrorMessage(tab);

        if (!keepass.isConnected) {
            return [];
        }

        const kpAction = kpActions.CREATE_NEW_GROUP;
        const nonce = keepassClient.getNonce();

        const messageData = {
            action: kpAction,
            groupName: groupName
        };

        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce);
        if (response) {
            keepass.updateLastUsed(keepass.databaseHash);
            return response;
        } else {
            logError('getDatabaseGroups rejected');
        }

        browserAction.showDefault(tab);
        return [];
    } catch (err) {
        logError(`createNewGroup failed: ${err}`);
        return [];
    }
};

keepass.getTotp = async function(tab, args = []) {
    const [ uuid, oldTotp ] = args;
    if (!keepass.featuresList.newTotp) {
        return oldTotp;
    }

    await keepass.autoReconnect(tab, true);
    const taResponse = await keepass.testAssociation(tab, [ false ]);
    if (!taResponse || !keepass.isConnected) {
        return;
    }

    const kpAction = kpActions.GET_TOTP;
    const nonce = keepassClient.getNonce();

    const messageData = {
        action: kpAction,
        uuid: uuid
    };

    try {
        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce);
        if (response) {
            keepass.updateLastUsed(keepass.databaseHash);
            return response.totp;
        }

        return;
    } catch (err) {
        logError(`getTotp failed: ${err}`);
    }
};

keepass.passkeysRegister = async function(tab, args = []) {
    try {
        const taResponse = await keepass.testAssociation(tab, [ false ]);
        if (!taResponse || !keepass.isConnected || args.length < 2) {
            browserAction.showDefault(tab);
            return null;
        }

        const kpAction = kpActions.PASSKEYS_REGISTER;
        const nonce = keepassClient.getNonce();
        const [ publicKey, origin ] = args;
        const passkeyPublicKey = JSON.parse(JSON.stringify(publicKey));
        const relatedOrigins = await keepass.getPasskeysRelatedOrigins(passkeyPublicKey?.rp?.id);

        const messageData = {
            action: kpAction,
            publicKey: passkeyPublicKey,
            origin: origin,
            relatedOrigins: relatedOrigins,
            groupName: page?.settings?.defaultPasskeyGroup,
            keys: keepass.getCryptoKeys()
        };

        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce);
        if (response) {
            return response;
        }

        browserAction.showDefault(tab);
        return null;
    } catch (err) {
        logError(`passkeysRegister failed: ${err}`);
        return null;
    }
};

keepass.passkeysGet = async function(tab, args = []) {
    try {
        const taResponse = await keepass.testAssociation(tab, [ false ]);
        if (!taResponse || !keepass.isConnected || args.length < 2) {
            browserAction.showDefault(tab);
            return null;
        }

        const kpAction = kpActions.PASSKEYS_GET;
        const nonce = keepassClient.getNonce();
        const [ publicKey, origin ] = args;
        const passkeyPublicKey = JSON.parse(JSON.stringify(publicKey));
        const relatedOrigins = await keepass.getPasskeysRelatedOrigins(passkeyPublicKey?.rpId);

        const messageData = {
            action: kpAction,
            publicKey: passkeyPublicKey,
            origin: origin,
            relatedOrigins: relatedOrigins,
            keys: keepass.getCryptoKeys()
        };

        const response = await keepassClient.sendMessage(kpAction, tab, messageData, nonce);
        if (response) {
            return response;
        }

        browserAction.showDefault(tab);
        return null;
    } catch (err) {
        logError(`passkeysGet failed: ${err}`);
        return null;
    }
};

//--------------------------------------------------------------------------
// Keyring
//--------------------------------------------------------------------------

keepass.migrateKeyRing = function() {
    return new Promise((resolve, reject) => {
        browser.storage.local.get('keyRing').then((item) => {
            const keyring = item.keyRing;
            // Change dates to numbers, for compatibility with Chromium based browsers
            if (keyring) {
                let num = 0;
                for (const keyHash in keyring) {
                    const key = keyring[keyHash];
                    [ 'created', 'lastUsed' ].forEach((fld) => {
                        const v = key[fld];
                        if (v instanceof Date && v.valueOf() >= 0) {
                            key[fld] = v.valueOf();
                            num++;
                        } else if (typeof v !== 'number') {
                            key[fld] = Date.now().valueOf();
                            num++;
                        }
                    });
                }
                if (num > 0) {
                    browser.storage.local.set({ keyRing: keyring });
                }
            }
            resolve();
        });
    });
};

keepass.saveKey = function(hash, id, key) {
    if (!Object.hasOwn(keepass.keyRing, hash)) {
        keepass.keyRing[hash] = {
            id: id,
            key: key,
            hash: hash,
            created: new Date().valueOf(),
            lastUsed: new Date().valueOf()
        };
    } else {
        keepass.keyRing[hash].id = id;
        keepass.keyRing[hash].key = key;
        keepass.keyRing[hash].hash = hash;
        keepass.keyRing[hash].created = new Date().valueOf();
        keepass.keyRing[hash].lastUsed = new Date().valueOf();
    }

    browser.storage.local.set({ 'keyRing': keepass.keyRing });
};

keepass.updateLastUsed = function(hash) {
    if (Object.hasOwn(keepass.keyRing, hash)) {
        keepass.keyRing[hash].lastUsed = new Date().valueOf();
        browser.storage.local.set({ 'keyRing': keepass.keyRing });
    }
};

// Update the databaseHash from legacy hash
keepass.updateDatabaseHash = function(oldHash, newHash) {
    if (!oldHash || !newHash || oldHash === newHash) {
        return;
    }

    if ((oldHash in keepass.keyRing)) {
        keepass.keyRing[newHash] = keepass.keyRing[oldHash];
        keepass.keyRing[newHash].hash = newHash;
        delete keepass.keyRing[oldHash];
        browser.storage.local.set({ 'keyRing': keepass.keyRing });
    }
};

keepass.getCryptoKey = function() {
    let dbkey = null;
    let dbid = null;

    if (!(keepass.databaseHash in keepass.keyRing)) {
        return [ dbid, dbkey ];
    }

    dbid = keepass.keyRing[keepass.databaseHash].id;

    if (dbid) {
        dbkey = keepass.keyRing[keepass.databaseHash].key;
    }

    return [ dbid, dbkey ];
};

keepass.getCryptoKeys = function() {
    const keys = [];

    for (const keyHash in keepass.keyRing) {
        keys.push({
            id: keepass.keyRing[keyHash].id,
            key: keepass.keyRing[keyHash].key
        });
    }

    return keys;
};

//--------------------------------------------------------------------------
// Connection
//--------------------------------------------------------------------------

keepass.reconnect = function(tab = null, connectionTimeout = 1500, quiet = false) {
    const reconnecting = connectAndAnnounce(tab, connectionTimeout, quiet).finally(() => {
        if (keepass.pendingReconnect === reconnecting) {
            keepass.pendingReconnect = null;
        }
    });

    keepass.pendingReconnect = reconnecting;
    return reconnecting;
};

const connectAndAnnounce = async function(tab, connectionTimeout, quiet) {
    // Change public keys timeout
    if (!await keepass.connect(tab, connectionTimeout, quiet)) {
        return false;
    }

    const hash = await keepass.getDatabaseHash(tab);
    if (hash !== '') {
        keepass.clearErrorMessage(tab);
    }

    await keepass.checkAssociation();
    await keepass.isConfigured();
    keepass.updateDatabaseHashToContent();
    return true;
};

// Opens a new native messaging port and exchanges keys. Callers that arrive meanwhile share the attempt.
// A quiet attempt, one that nobody asked for, reports no failure: nothing was connected before it, and nothing is after.
keepass.connect = async function(tab, connectionTimeout, quiet = false) {
    // Someone who asks is not given the failure of a quiet attempt. Cipher may have been started during it.
    while (!quiet && keepass.isQuietAttempt) {
        if (await keepass.pendingKeyExchange) {
            return true;
        }
    }

    keepass.pendingKeyExchange ??= (async () => {
        keepass.isQuietAttempt = quiet;
        keepassClient.connectToNative();
        keepass.generateNewKeyPair();
        const connected = await keepass
            .changePublicKeys(tab, !!connectionTimeout, connectionTimeout)
            .catch(() => false);

        // A port without a key exchange is of no use, and would keep the next attempt from being made
        if (!connected && keepassClient.nativePort) {
            keepassClient.nativePort.disconnect();
            onDisconnected();
        }

        // Back off while Cipher does not answer
        keepass.reconnectDelay = connected ? 0
            : Math.min(keepass.reconnectDelay * 2 || RECONNECT_FIRST_DELAY, RECONNECT_MAX_DELAY);
        keepass.lastConnectAttempt = Date.now();
        keepass.reconnectNotBefore = keepass.lastConnectAttempt + keepass.reconnectDelay;
        if (connected) {
            cancelDeferredPageAttempt();
        }

        return connected;
    })().finally(() => {
        keepass.isQuietAttempt = false;
        keepass.pendingKeyExchange = null;
    });

    return keepass.pendingKeyExchange;
};

// A connection that cannot be replaced: one is there or being made, or a request such as a pairing waits on its port
keepass.isPortInUse = function() {
    return !!keepass.pendingKeyExchange || keepass.isConnected || keepass.isAssociating
        || messageBuffer.buffer.length > 0;
};

// How long pages still have to wait before the next attempt
const pageReconnectWait = function() {
    // The clock can have been set back since
    const elapsed = Date.now() - keepass.lastConnectAttempt;
    return elapsed >= 0 && elapsed < PAGE_RECONNECT_GAP ? PAGE_RECONNECT_GAP - elapsed : 0;
};

const connectForPage = async function() {
    if (await keepass.reconnect(null, PAGE_CONNECT_TIMEOUT, true)) {
        keepass.updatePopup();
    }
};

const cancelDeferredPageAttempt = function() {
    clearTimeout(keepass.pageReconnectTimer);
    keepass.pageReconnectTimer = null;
};

// The one attempt owed to the pages that came too soon. Nothing follows it if it fails.
const deferredPageAttempt = async function() {
    keepass.pageReconnectTimer = null;
    if (keepass.isPortInUse()) {
        return;
    }

    // Someone else has tried meanwhile, so the gap ends later
    const wait = pageReconnectWait();
    if (wait > 0) {
        keepass.pageReconnectTimer = setTimeout(deferredPageAttempt, wait);
        return;
    }

    await connectForPage();
};

// Looks for Cipher because a page is being loaded or looked at. It may not have been running before.
keepass.reconnectForPage = async function(tab) {
    if (keepass.isPortInUse()) {
        return;
    }

    // Too soon after the last attempt: try once when the gap ends, or Cipher started meanwhile would go unnoticed
    const wait = pageReconnectWait();
    if (wait > 0) {
        if (tab?.id && !tab.active) {
            keepass.waitingTabs.add(tab.id);
        }

        keepass.pageReconnectTimer ??= setTimeout(deferredPageAttempt, wait);
        return;
    }

    // This is the attempt that one was waiting to make
    cancelDeferredPageAttempt();
    await connectForPage();
};

// Connects again when something needs Cipher and the connection is gone. Nothing polls. Attempts made on the
// user's behalf are not held back by the delay. Returns true if a connection was made for this call.
keepass.autoReconnect = async function(tab, userAction = false) {
    if (keepass.pendingKeyExchange) {
        return userAction && keepass.isQuietAttempt ? keepass.reconnect(tab) : keepass.pendingKeyExchange;
    }

    if (keepass.isPortInUse()) {
        return false;
    }

    if (!userAction && Date.now() < keepass.reconnectNotBefore) {
        return false;
    }

    return keepass.reconnect(tab);
};

// Tells if Cipher is there. A connection that it has closed is only noticed when something is sent down it.
keepass.checkConnection = async function(tab) {
    // Nothing is answered while the user is being asked about a pairing
    if (keepass.isConnected && !keepass.isAssociating) {
        await keepass.getDatabaseHash(tab);
    }

    await keepass.autoReconnect(tab, true);
    return keepass.isKeePassXCAvailable;
};

//--------------------------------------------------------------------------
// Utils
//--------------------------------------------------------------------------

keepass.getErrorMessage = async function(tab, errorCode) {
    return kpErrors.getError(errorCode);
};

keepass.generateNewKeyPair = function() {
    keepass.keyPair = nacl.box.keyPair();
};

keepass.isConfigured = async function() {
    if (typeof(keepass.databaseHash) === 'undefined') {
        const hash = keepass.getDatabaseHash();
        return Object.hasOwn(keepass.keyRing, hash);
    }

    return keepass.databaseHash in keepass.keyRing;
};

keepass.checkDatabaseHash = async function(tab) {
    return keepass.databaseHash;
};

keepass.isAssociated = function() {
    return (keepass.associated.value && keepass.associated.hash && keepass.associated.hash === keepass.databaseHash);
};

keepass.setcurrentKeePassXCVersion = function(version) {
    if (version) {
        keepass.currentKeePassXC = version;
    }
};

// Implements retrieval of Related Origin Requests for passkeys
// https://www.w3.org/TR/webauthn-3/#sctn-related-origins
keepass.getPasskeysRelatedOrigins = async function(rpId) {
    if (!rpId) {
        return [];
    }

    try {
        const response = await fetch(`https://${rpId}/.well-known/webauthn`, {
            signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT),
        });

        // Basic reply validation, see: https://www.w3.org/TR/webauthn-3/#sctn-validating-relation-origin
        const isJson = response?.headers?.get('content-type')?.includes('application/json');
        if (!isJson) {
            logError('getRelatedOrigins error: Content-Type is not JSON');
            return [];
        }

        const jsonData = await response.json();
        if (!Array.isArray(jsonData?.origins)
            || jsonData?.origins?.length === 0
            || jsonData?.origins?.length > MAX_RELATED_ORIGIN_LABELS
            || !jsonData?.origins?.every((origin) => typeof origin === 'string')) {
            logError(
                `getRelatedOrigins error: origins is not a list of strings, or it exceeds the maximum count of ${MAX_RELATED_ORIGIN_LABELS}`,
            );
            return [];
        }

        return jsonData.origins;
    } catch (ex) {
        logError(`getRelatedOrigins error: ${ex}`);
    }

    return [];
};

keepass.clearErrorMessage = function(tab) {
    tabs.updateTabValues(tab?.id, { errorMessage: undefined });
};

keepass.handleError = function(tab, errorCode, errorMessage = '') {
    if (typeof errorMessage !== 'string' || errorMessage.length === 0) {
        errorMessage = kpErrors.getError(errorCode);
    }

    logError(`${errorCode}: ${errorMessage}`);
    tabs.updateTabValues(tab?.id, { errorMessage: errorMessage });
};

// Store the colour Cipher has chosen and repaint the toolbar icon.
//
// Persisted rather than kept in memory because the icon has to be right at
// browser startup, before anything has connected. Called from two places: the
// handshake, which carries the current value on every connection, and the
// icon-color signal, which covers a change made while already connected.
keepass.setIconColor = async function(color) {
    if (!page?.settings || !ICON_COLORS.includes(color) || page.settings.iconColor === color) {
        return;
    }

    page.settings.iconColor = color;
    await browser.storage.local.set({ 'settings': page.settings });
    keepass.updatePopup();

    // Pages already open loaded their settings before the change, so their
    // in-field icons are told directly (content/cipher-icons.js). Tabs without
    // a content script -- about: pages, the store, anything not http -- reject
    // the message, and that is not worth reporting.
    const openTabs = await browser.tabs.query({}).catch(() => []);
    for (const tab of openTabs) {
        if (tab?.id !== undefined) {
            browser.tabs.sendMessage(tab.id, { action: 'cipher_icon_color', color: color }).catch(() => {});
        }
    }
};

// tabList is a Map, so it has a size and not a length. Reading .length gave
// undefined, and `undefined > 0` is false, so this never repainted anything:
// every caller that is not driven by a tab event -- the icon-color signal and
// the database-locked/unlocked signals both go through here -- silently did
// nothing, and the toolbar icon only caught up when a tab event happened to
// call browserAction.showDefault() by another route.
//
// The toolbar icon is set for each tab, so every tab in view needs it. The
// others get theirs when they are activated.
keepass.updatePopup = async function() {
    if (page && tabs.tabList.size > 0) {
        const activeTabs = await browser.tabs.query({ active: true }).catch(() => []);
        activeTabs.forEach(tab => browserAction.showDefault(tab));
    }
};

// Updates the database hashes to content script
keepass.updateDatabase = async function() {
    keepass.associated.value = false;
    keepass.associated.hash = null;
    page.clearAllLogins();

    await keepass.testAssociation(null, [ true ]);
    if (keepass.isAssociated()) {
        keepass.settleUnlockWaiters(true);
    } else if (!keepass.isDatabaseClosed) {
        // Another safe was opened, one that is not paired
        keepass.settleUnlockWaiters(false);
    }

    keepass.updatePopup();
    keepass.updateDatabaseHashToContent();
};

keepass.updateDatabaseHashToContent = async function() {
    try {
        // Get all active tabs from all windows
        const currentWindowTabs = await browser.tabs.query({ active: true, currentWindow: true, discarded: false });
        const otherTabs = await browser.tabs.query({ active: true, currentWindow: false, discarded: false });
        const allTabs = [ ...currentWindowTabs, ...otherTabs ];

        if (keepass.isConnected) {
            const told = new Set(allTabs.map(tab => tab?.id));
            allTabs.push(...[ ...keepass.waitingTabs ].filter(id => !told.has(id)).map(id => ({ id })));
            keepass.waitingTabs.clear();
        }

        for (const tab of allTabs) {
            if (tab?.id) {
                // Send message to content script
                browser.tabs.sendMessage(tab.id, {
                    action: 'check_database_hash',
                    hash: { old: keepass.previousDatabaseHash, new: keepass.databaseHash },
                    connected: keepass.isKeePassXCAvailable
                }).catch((err) => {
                    logError('No content script available for this tab.');
                });
            }
        }

        keepass.previousDatabaseHash = keepass.databaseHash;
    } catch (err) {
        logError(`updateDatabaseHashToContent failed: ${err}`);
    }
};

keepass.updateFeaturesList = function (currentVersion) {
    const versionResults = keepass.compareMultipleVersions([
        keepass.requiredKeePassXC,
        '2.6.1',
        '2.7.0',
        '2.7.7',
        '2.7.10'
    ], currentVersion);

    keepass.featuresList = {
        downloadFaviconAfterSave: versionResults['2.7.0'],
        newTotp: versionResults['2.6.1'],
        passwordGenerator: versionResults['2.7.0'],
        passkeys: versionResults['2.7.7'],
        passkeysDefaultGroup: versionResults['2.7.10']
    };
};

// Expects an array of versions to compare
keepass.compareMultipleVersions = function(versions, current, canBeEqual = true) {
    if (!Array.isArray(versions)) {
        return {};
    }

    const result = {};
    for (const version of versions) {
        result[version] = compareVersion(version, current, canBeEqual);
    }

    return result;
};

const removeDuplicateEntries = function(arr) {
    const newArray = [];

    for (const a of arr) {
        if (newArray.some(i => i.uuid === a.uuid)) {
            continue;
        }

        newArray.push(a);
    }

    return newArray;
};

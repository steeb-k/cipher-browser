'use strict';

const kpxcPasswordIcons = {};
kpxcPasswordIcons.icons = [];

kpxcPasswordIcons.newIcon = function(field, databaseState = DatabaseState.DISCONNECTED) {
    kpxcPasswordIcons.icons.push(new PasswordIcon(field, databaseState));
};

kpxcPasswordIcons.switchIcon = function(state) {
    kpxcPasswordIcons.icons.forEach(u => u.switchIcon(state));
};

kpxcPasswordIcons.isValid = function(field) {
    if (!field
        || field.readOnly
        || field.offsetWidth < MIN_INPUT_FIELD_OFFSET_WIDTH
        || kpxcIcons.hasIcon(field)
        || !kpxcFields.isVisible(field)) {
        return false;
    }

    return true;
};


class PasswordIcon extends Icon {
    constructor(field, databaseState = DatabaseState.DISCONNECTED) {
        super(field, kpxcIcons.iconTypes.PASSWORD, databaseState);
        this.nextFieldExists = false;

        this.initField(field);
        kpxcIcons.monitorIconPosition(this);
    }
}

PasswordIcon.prototype.initField = function(field) {
    // Observer the visibility
    if (this.observer) {
        this.observer.observe(field);
    }

    this.createIcon(field);
    this.inputField = field;
};

PasswordIcon.prototype.createIcon = function(field) {
    const className = getIconClass('key');
    const size = this.calculateIconSize(field);

    const icon = kpxcUI.createElement('div', 'kpxc kpxc-pwgen-icon ' + className,
        {
            'title': tr('passwordGeneratorGenerateText'),
            'size': size,
            'kpxc-pwgen-field-id': field.getAttribute('data-kpxc-id'),
            'popover': 'manual'
        });

    if (kpxcFields.popoverSupported) {
        icon.style.margin = 0;
    } else {
        icon.style.zIndex = '10000000';
    }
    icon.style.width = Pixels(size);
    icon.style.height = Pixels(size);

    if (this.databaseState === DatabaseState.DISCONNECTED || this.databaseState === DatabaseState.LOCKED) {
        icon.style.filter = 'saturate(0%)';
    }

    icon.addEventListener('click', async function(e) {
        if (!e.isTrusted) {
            return;
        }

        if (e.shiftKey) {
            if (kpxcFields.popoverSupported) {
                icon.hidePopover();
            } else {
                icon.style.display = 'none';
            }
            return;
        }

        e.stopPropagation();
        kpxcPasswordGenerator.showPasswordGenerator(field);
    });

    icon.addEventListener('mousedown', ev => ev.stopPropagation());
    icon.addEventListener('mouseup', ev => ev.stopPropagation());

    kpxcIcons.setIconPosition(icon, field, this.rtl);
    this.icon = icon;
    this.createWrapper('css/pwgen.css');
    if (kpxcFields.popoverSupported) {
        icon.showPopover();
    }
};


const kpxcPasswordGenerator = {};

kpxcPasswordGenerator.lastRequest = 0;

// Without a field, as from the context menu or the shortcut, the focused one is used
kpxcPasswordGenerator.showPasswordGenerator = async function(field) {
    if (field) {
        await kpxcPasswordGenerator.generate(field);
        return;
    }

    // The shortcut reaches every frame, and each of them remembers its own focused field
    const elem = kpxcPasswordGenerator.getFocusedElement();
    if (!document.hasFocus() || matchesWithNodeName(elem, 'IFRAME') || matchesWithNodeName(elem, 'FRAME')) {
        return;
    }

    if (!kpxcPasswordGenerator.isPasswordField(elem)) {
        kpxcUI.createNotification('warning', tr('passwordGeneratorChooseField'));
        return;
    }

    await kpxcPasswordGenerator.generate(elem);
};

kpxcPasswordGenerator.getFocusedElement = function() {
    let elem = document.activeElement;
    while (elem?.shadowRoot?.activeElement) {
        elem = elem.shadowRoot.activeElement;
    }

    return elem;
};

kpxcPasswordGenerator.generate = async function(field) {
    // Only the last of several requests is filled
    const request = ++kpxcPasswordGenerator.lastRequest;
    const isLast = () => request === kpxcPasswordGenerator.lastRequest;

    // A login submitted in a frame of another origin is not offered for saving, and the password would be lost
    if (!kpxcPasswordGenerator.canBeSaved()) {
        kpxcUI.createNotification('error', tr('passwordGeneratorEmbeddedPage'));
        return;
    }

    // As when filling: connect again if need be, and have a locked safe unlocked
    if (!await kpxc.reconnect() || !isLast()) {
        return;
    }

    if (kpxc.databaseState === DatabaseState.LOCKED) {
        kpxcUI.createNotification('warning', tr('passwordGeneratorWaitingForUnlock'));
        const unlocked = await sendMessage('wait_for_unlock');
        await kpxc.updateDatabaseState();
        if (!isLast()) {
            return;
        }

        if (!unlocked && kpxc.databaseState !== DatabaseState.UNLOCKED) {
            kpxcUI.createNotification('error', tr('passwordGeneratorStillLocked'));
            return;
        }
    }

    // Not known before the first connection
    if (!await isPasswordGeneratorSupported()) {
        kpxcUI.createNotification('error', tr('passwordGeneratorNotSupported'));
        return;
    }

    const password = await sendMessage('generate_password');
    if (!isLast()) {
        return;
    }

    if (!password) {
        const status = await sendMessage('get_status', [ true ]);
        const isUnpaired = !status?.databaseClosed && !status?.configured;
        let message = status?.error || tr('errorMessageUnknown');
        if (!status?.keePassXCAvailable) {
            // Cipher has quit during the request
            message = tr('errorNotConnected');
        } else if (isUnpaired) {
            message = tr('popupNotConfigured');
        }

        kpxcUI.createNotification('error', message);
        return;
    }

    kpxcPasswordGenerator.fill(field, password);
};

// As the save banner, which needs the top page. @see kpxcForm.activateCredentialBanner
kpxcPasswordGenerator.canBeSaved = function() {
    try {
        return Boolean(window.top.location.href);
    } catch (_e) {
        return false;
    }
};

// A revealed password is in a text field
kpxcPasswordGenerator.isPasswordField = function(elem) {
    if (!matchesWithNodeName(elem, 'INPUT') || elem.readOnly || elem.disabled) {
        return false;
    }

    return elem.getLowerCaseAttribute('type') === 'password'
        || /\b(new|current)-password\b/.test(elem.getLowerCaseAttribute('autocomplete'))
        || kpxc.combinations.some(c => c.passwordInputs?.includes(elem));
};

// Returns the fields the new password belongs to: the given one and its repetition, but not the current password
kpxcPasswordGenerator.getTargets = function(elem) {
    const hasAutocomplete = (f, value) => f.getLowerCaseAttribute('autocomplete')?.split(/\s+/).includes(value);
    const isNew = f => hasAutocomplete(f, 'new-password');
    const isCurrent = f => !isNew(f) && (hasAutocomplete(f, 'current-password')
        || /(^|[-_.[\s])(old|cur)|current/i.test(`${f.name} ${f.id}`));
    const isShown = f => f.getClientRects().length > 0 && getComputedStyle(f).visibility === 'visible';

    const candidates = elem.form ? elem.form.elements : elem.getRootNode().querySelectorAll('input');
    const fields = Array.from(candidates).filter(f => f === elem
        || (f.form === elem.form && kpxcPasswordGenerator.isPasswordField(f) && isShown(f)));

    // Three fields without any hint are the current, the new and the repeated password. @see kpxcForm.getNewPassword
    const isMarked = fields.some(isNew);
    const isChangeForm = fields.length > 2;
    let newFields = fields;
    if (isMarked) {
        newFields = fields.slice(fields.findIndex(isNew));
    } else if (isChangeForm) {
        newFields = fields.slice(-2);
    }
    newFields = newFields.filter(f => !isCurrent(f));

    const index = newFields.indexOf(elem);
    if (index < 0) {
        return newFields.length > 0 ? newFields.slice(0, 2) : [ elem ];
    }

    // The first of just two fields can be the current password, unless they say otherwise
    const other = newFields[index + 1] ?? (isMarked || isChangeForm ? newFields[index - 1] : undefined);
    return other ? [ elem, other ] : [ elem ];
};

kpxcPasswordGenerator.fill = function(elem, password) {
    // The page may have replaced the field in the meantime
    if (!elem?.isConnected || !password) {
        return;
    }

    const targets = kpxcPasswordGenerator.getTargets(elem);
    if (targets.some(f => f.maxLength >= 0 && password.length > f.maxLength)) {
        kpxcUI.createNotification('error', tr('passwordGeneratorErrorTooLong'));
        return;
    }

    for (const field of targets) {
        field.value = password;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
    }
};

const isPasswordGeneratorSupported = async function() {
    const response = await browser.runtime.sendMessage({
        action: 'get_features_list'
    });
    return response?.passwordGenerator;
};

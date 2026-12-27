'use strict';

/**
 * @Object kpxcForm
 * Identifies form submits and password changes.
 */
const kpxcForm = {};
kpxcForm.formButtonQuery = 'button[type=button], button[type=submit], input[type=button], input[type=submit], button:not([type]), div[role=button]';
kpxcForm.savedCustomInputs = [];
kpxcForm.savedForms = [];
kpxcForm.submitTriggered = false;

// What was read from the fields when an event began, until our listener after the page's own is reached
kpxcForm.submissions = new WeakMap();

// Reads a submitted login. The fields are read before the page's own handlers can change them.
kpxcForm.readCredentials = function(usernameValue, passwordInputs, passwordField, usernameField) {
    let passwordValue = '';
    // Check if the form has three password fields -> a possible password change form
    if (passwordInputs && passwordInputs.length >= 2) {
        passwordValue = kpxcForm.getNewPassword(passwordInputs);
    } else if (passwordField) {
        // Use the combination password field instead
        passwordValue = passwordField.value;
    }

    // Throws in a frame of another origin, where nothing is offered for saving
    const url = trimURL(kpxc.settings.saveDomainOnlyNewCreds ? window.top.location.origin : window.top.location.href);
    return [ usernameValue, passwordValue, url, kpxc.credentials, {
        hasUsername: Boolean(usernameField?.value),
        isTypedUsername: Boolean(usernameField?.value && !usernameField.readOnly && !usernameField.disabled),
        passwordFilled: Boolean(passwordField && kpxcFields.isVisible(passwordField)),
        // Without an open safe there is nothing to compare with. It is looked up after the unlock.
        unchecked: kpxc.databaseState !== DatabaseState.UNLOCKED,
        // A frame that stays, or is loaded again, looks after its own login. See kpxc.isOwnSubmission.
        fromFrameAt: window.self !== window.top ? Date.now() : undefined,
    } ];
};

// Keeps what was read until the event has got to onSubmitted
kpxcForm.keepSubmission = function(e, ...fields) {
    try {
        kpxcForm.submissions.set(e, kpxcForm.readCredentials(...fields));
    } catch (err) {
        logDebug('Submitted login is not used: ' + err);
    }
};

// Hands a submitted login to the background script and shows the Credential Banner if it is new.
// The page can be gone right after a submit, and this script with it: there is nothing to wait for before the
// message is on its way. What takes time is done in the background.
kpxcForm.activateCredentialBanner = async function(submission) {
    kpxcForm.submitTriggered = true;
    try {
        const passwordValue = submission[1];
        const username = await sendMessage('page_submit', submission);

        // Show the banner if the page does not reload. No username means that the login is saved already.
        if (typeof username === 'string') {
            const isHeld = submission[4].unchecked;
            kpxc.rememberCredentials(username, passwordValue, undefined, undefined, true, { isHeld });
        } else if (kpxcBanner.created && !kpxcBanner.saving && !kpxcBanner.closing
            && kpxc.credentials.some(c => c.login === kpxcBanner.credentials.username && c.password === passwordValue)) {
            // The banner is still there for a wrong password that was tried before
            kpxcBanner.discard();
        }
    } finally {
        kpxcForm.submitTriggered = false;
    }
};

// Calls read as the event begins, and sends off what it returns after the page's own handlers. Nothing is sent if one
// of them stops the event.
kpxcForm.addSubmitListener = function(elem, type, read) {
    elem.addEventListener(type, read, true);
    elem.addEventListener(type, kpxcForm.onSubmitted);
};

kpxcForm.onSubmitted = async function(e) {
    const submission = kpxcForm.submissions.get(e);
    kpxcForm.submissions.delete(e);

    // Prevent multiple simultaneous submits
    if (submission && !kpxcForm.submitTriggered) {
        await kpxcForm.activateCredentialBanner(submission);
    }
};

// Returns true if form has been already saved
kpxcForm.formIdentified = function(form) {
    return kpxcForm.savedForms.some(f => f.form === form);
};

// Return input fields from our Object array
kpxcForm.getCredentialFieldsFromForm = function(form) {
    for (const savedForm of kpxcForm.savedForms) {
        if (savedForm.form === form) {
            // If savedForm has no values, query the form instead
            return [
                savedForm.username || form?.querySelector('input[type=text]'),
                savedForm.password || form?.querySelector('input[type=password]'),
                savedForm.passwordInputs,
                savedForm.totp ];
        }
    }

    return [];
};

// Get the form submit button instead if action URL is same as the page itself
kpxcForm.getFormSubmitButton = function(form) {
    if (!form || !form.action || typeof form.action !== 'string') {
        return;
    }

    const hasPasswordClassOrId = (button) => button
        && (button?.classList.value?.toLowerCase()?.includes('password')
            || button?.id?.toLowerCase()?.includes('password'));
    const action = kpxc.submitUrl || form.action;

    // Check if the site needs a special handling for retrieving the form submit button
    const exceptionButton = kpxcSites.formSubmitButtonExceptionFound(form);
    if (exceptionButton) {
        return exceptionButton;
    }

    if (action.includes(document.location.origin + document.location.pathname)) {
        for (const i of form.elements) {
            if (i.type === 'submit') {
                return i;
            }
        }
    }

    // Try to find another button. Select the last one.
    // If any formaction overriding the default action is set, ignore those buttons.
    const buttons = Array.from(form.querySelectorAll(kpxcForm.formButtonQuery)).filter(
        b => !b.getAttribute('formAction')
    );
    if (buttons.length > 0) {
        const lastButton = buttons.at(-1);
        // Accept button if it has no indication for password
        if (!hasPasswordClassOrId(lastButton)) {
            return buttons.at(-1);
        }
    }

    // Try to find similar buttons outside the form which are added via 'form' property
    for (const e of form.elements) {
        const isSubmitButton = matchesWithNodeName(e, 'BUTTON')
            && (e.type === 'button' || e.type === 'submit' || e.type === '');
        const isInputButton = matchesWithNodeName(e, 'INPUT') && (e.type === 'button' || e.type === 'submit');
        if ((isSubmitButton || isInputButton) && !hasPasswordClassOrId(e)) {
            return e;
        }
    }

    logDebug('No form submit button found.');
    return undefined;
};

// Retrieve new password from a form with three elements: Current, New, Repeat New
kpxcForm.getNewPassword = function(passwordInputs = []) {
    if (passwordInputs.length < 2) {
        logDebug('Error: Not enough input fields to detect possible new password.');
        return '';
    }

    // Just two password fields, current and new
    if (passwordInputs.length === 2 && passwordInputs[0] !== passwordInputs[1]) {
        return passwordInputs[1].value;
    }

    // Choose the last three password fields. The first ones are almost always for something else
    const current = passwordInputs[passwordInputs.length - 3]?.value;
    const newPass = passwordInputs[passwordInputs.length - 2]?.value;
    const repeatNew = passwordInputs[passwordInputs.length - 1]?.value;

    if ((newPass === repeatNew && current !== newPass && current !== repeatNew)
        || (current === newPass && repeatNew !== newPass && repeatNew !== current)) {
        return newPass;
    }

    logDebug('Error: No valid new password found.');
    return '';
};

// Returns the username value from an input field or selected login.
// Null if there are several logins, and the background script knows which one of them was used.
kpxcForm.getUsernameValue = function(usernameField) {
    if (usernameField) {
        return usernameField.value || usernameField.placeholder;
    } else if (kpxc.credentials.length === 1) {
        // Single entry found for the page, use the username of it instead of an empty one
        return kpxc.credentials[0].login;
    }

    return null;
};

// Initializes form and attaches the submit button to our own callback
kpxcForm.initForm = function(form, credentialFields) {
    if (!form.action || typeof form.action !== 'string') {
        logDebug('Error: Form action is not found.');
        return;
    }

    if (!kpxcForm.formIdentified(form) && (credentialFields.password || credentialFields.username)
        || form.action.startsWith(kpxcSites.googlePasswordFormUrl)) {
        kpxcForm.saveForm(form, credentialFields);
        kpxcForm.addSubmitListener(form, 'submit', kpxcForm.onSubmit);

        const submitButton = kpxcForm.getFormSubmitButton(form);
        if (submitButton) {
            kpxcForm.addSubmitListener(submitButton, 'click', kpxcForm.onSubmit);
        }

        kpxcUI.pageObserver.observe(form, OBSERVER_OPTIONS);
    }
};

// Initialize a "form" where three different password input fields are in a combination
kpxcForm.initCustomForm = function(combinations) {
    if (combinations?.length >= 2 && combinations?.every(c => !c?.form && !c.username && c.password)) {
        kpxcForm.savedCustomInputs = [];
        const submitButton = kpxcSites.formSubmitButtonExceptionFound();
        if (submitButton) {
            kpxcForm.savedCustomInputs = combinations?.map(c => c.password);
            kpxcForm.addSubmitListener(submitButton, 'click', kpxcForm.onCustomFormSubmit);
        }
    }
};

// Identifies a submit button from the page outside any form
kpxcForm.initSubmitButtonFromPage = function() {
    let submitButton = kpxcSites.formSubmitButtonExceptionFound();    
    submitButton ??= $('button[type=submit], button.login');
    if (submitButton) {
        kpxcForm.addSubmitListener(submitButton, 'click', kpxcForm.onSubmit);
    }
};

// Triggers when a custom form has been identified with a specific form submit button
kpxcForm.onCustomFormSubmit = function(e) {
    if (!e.isTrusted || kpxcForm.savedCustomInputs?.length === 0) {
        return;
    }

    kpxcForm.keepSubmission(e, kpxcForm.getUsernameValue(), kpxcForm.savedCustomInputs);
};

// Triggers when form is submitted. @see kpxcForm.addSubmitListener
kpxcForm.onSubmit = function(e) {
    if (!e.isTrusted) {
        return;
    }

    // Prevent multiple simultaneous submits
    if (kpxcForm.submitTriggered) {
        return;
    }

    const searchForm = f => {
        if (matchesWithNodeName(f, 'FORM')) {
            return f;
        }
    };

    // Traverse parents if the form is not found.
    let form = matchesWithNodeName(this, 'FORM')
        ? this
        : kpxcFields.traverseParents(this, searchForm, searchForm, () => null);

    // Check for extra forms from sites.js
    if (!form) {
        form = kpxcSites.savedForm;
    }

    // Still not found? Try using the first one from kpxcForm.savedForms
    if (!form && kpxcForm.savedForms.length > 0) {
        form = kpxcForm.savedForms[0].form;
    }

    // Try choosing inputs from the last combination detected.
    // Needed if initSubmitButtonFromPage() has been used.
    let usernameField;
    let passwordField;
    let passwordInputs = [];
    if (!form && kpxc.combinations.length > 0) {
        usernameField = kpxc.combinations.at(-1)?.username;
        passwordField = kpxc.combinations.at(-1)?.password;
        passwordInputs = kpxc.combinations.at(-1)?.passwordInputs;
    } else {
        [ usernameField, passwordField, passwordInputs ] = kpxcForm.getCredentialFieldsFromForm(form);
    }

    if (!form && !usernameField && !passwordField) {
        logDebug('Error: No form found for submit detection.');
        return;
    }

    // Use the first text field in the form if only username input is missing
    const usernameValue = kpxcForm.getUsernameValue(!usernameField && passwordField
        ? form?.querySelector('input[type=text]')
        : usernameField);

    kpxcForm.keepSubmission(e, usernameValue, passwordInputs, passwordField, usernameField);
};

// Save form to Object array
kpxcForm.saveForm = function(form, combination) {
    kpxcForm.savedForms.push({
        form: form,
        username: combination.username,
        password: combination.password,
        totp: combination.totp,
        totpInputs: Array.from(form.elements).filter(
            e => matchesWithNodeName(e, 'INPUT') && kpxcTOTPIcons.isValid(e),
        ),
        passwordInputs: Array.from(form.elements).filter(
            e => matchesWithNodeName(e, 'INPUT') && e.type === 'password',
        )
    });
};

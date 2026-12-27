'use strict';

/**
 * Color the in-field icons to match the color chosen in Cipher.
 *
 * The icons live in closed shadow roots created by icon.js, out of reach of
 * the page. The image is applied by setting a custom property on each icon
 * element inside its shadow root, which css/cipher-icons.css then picks up.
 * The property holds an extension URL, so it must never be set on anything the
 * page can see: in Firefox that URL carries a UUID unique to the profile.
 *
 * The color arrives with the settings, which the background stores when
 * Cipher sends it (keepass.setIconColor), and is pushed here directly when it
 * changes while this page is open.
 */
const cipherIcons = {};

cipherIcons.FIELD_ICONS = [ 'unlock', 'totp', 'key' ];
cipherIcons.DARK_SCHEME = window.matchMedia('(prefers-color-scheme: dark)');
cipherIcons.color = undefined;
cipherIcons.icons = new Set();

// The directory under icons/field to draw from. Monochrome follows the page's
// color scheme the same way the toolbar follows the browser's: "dark" holds
// the light icon, for a dark page, as tools/generate-icons.py explains.
cipherIcons.theme = function(color) {
    if (color === 'monochrome') {
        return cipherIcons.DARK_SCHEME.matches ? 'dark' : 'light';
    }

    return ICON_COLORS.includes(color) ? color : 'colored';
};

// Sets the image properties on one icon element
cipherIcons.paint = function(icon) {
    const theme = cipherIcons.theme(cipherIcons.color);
    for (const name of cipherIcons.FIELD_ICONS) {
        const url = browser.runtime.getURL(`icons/field/${theme}/${name}.svg`);
        icon.style.setProperty(`--cipher-icon-${name}`, `url("${url}")`);
    }
};

// Called by icon.js for each new icon, with the element inside its shadow root
cipherIcons.register = function(icon) {
    cipherIcons.icons.add(icon);
    cipherIcons.paint(icon);
};

cipherIcons.unregister = function(icon) {
    cipherIcons.icons.delete(icon);
};

cipherIcons.apply = function(color) {
    cipherIcons.color = color;
    cipherIcons.icons.forEach(cipherIcons.paint);
};

cipherIcons.init = async function() {
    try {
        const settings = await sendMessage('load_settings');
        cipherIcons.apply(settings?.iconColor);
    } catch (err) {
        logError(`cipherIcons: cannot load settings: ${err}`);
    }

    cipherIcons.DARK_SCHEME.addEventListener('change', () => cipherIcons.apply(cipherIcons.color));

    browser.runtime.onMessage.addListener((req) => {
        if (req?.action === 'cipher_icon_color') {
            cipherIcons.apply(req.color);
        }
    });
};

cipherIcons.init();

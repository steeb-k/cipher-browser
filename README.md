# Cipher Bridge

Browser extension for [Cipher](https://github.com/steeb-k/cipher), a fork of
[KeePassXC-Browser](https://github.com/keepassxreboot/keepassxc-browser) that
talks to Cipher instead of KeePassXC over the same
[native messaging](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging)
protocol.

## Installing

Cipher Bridge is submitted to [addons.mozilla.org](https://addons.mozilla.org/firefox/addon/cipher-bridge/)
as a public listing. Once Mozilla's review is through, that is the way to
install it on Firefox: it is signed, and Firefox updates it by itself. Each
release is submitted with `tools/sign-xpi.sh listed`.

Until then, or for a build of your own, package the extension from this
checkout:

```
tools/package-xpi.py            # -> dist/cipher-bridge-<version>.xpi
tools/package-xpi.py chromium   # -> dist/cipher-bridge-<version>-chromium.zip
```

Firefox ESR, Developer Edition and Nightly install an unsigned XPI once
`xpinstall.signatures.required` is set to `false` in `about:config`; release
Firefox refuses unsigned add-ons, and needs a build signed through
`tools/sign-xpi.sh`. Then open `about:addons`, choose *Install Add-on From
File* from the gear menu, and pick the XPI. For a single session,
`about:debugging` → *Load Temporary Add-on* works on any Firefox.

Chromium loads `keepassxc-browser/` unpacked from `chrome://extensions` with
developer mode on, after `tools/stage-manifest.py chromium`.

### Connecting to Cipher

The browser launches a small proxy that relays messages to Cipher's socket,
and has to be told about it by a native messaging host manifest. Cipher
writes that manifest itself, for Firefox, LibreWolf, Chromium, Chrome, Brave,
Vivaldi and Edge, whenever browser integration is on.

Turn browser integration on in Cipher's preferences, then press *Connect* in
the extension's toolbar popup and name the association when Cipher asks.

A browser installed as a Flatpak or a Snap cannot start a program outside
its own sandbox, so it cannot reach Cipher.

## How it works

Cipher Bridge communicates with Cipher through `cipher-proxy`, which listens
on STDIN/STDOUT and forwards the messages over a Unix domain socket to the
running application. Cipher can be started and used normally; the extension
starts only the proxy, so there is no risk of shutting Cipher down or losing
unsaved changes. If Cipher is restarted, or started after the browser, the
extension connects again when you open the popup or next ask it to fill. It
does not poll in the background. The popup's **Reload** button and
**Reconnect** in the settings do the same on demand.

Global Auto-Type and the WebSocket connection of KeePassXC-Browser are not
included: Cipher supports neither.

## Requested permissions

| Name  | Reason |
| ----- | ----- |
| `activeTab`               | To get URL of the current tab |
| `contextMenus`            | To show context menu items |
| `clipboardWrite`          | Allows password to be copied from password generator to clipboard |
| `nativeMessaging`         | Allows communication with the Cipher application |
| `notifications`           | To show browser notifications |
| `offscreen`               | For accessing system theme when setting icon colors (Chrome only) |
| `privacy`                 | For setting the extension as default password manager |
| `storage`                 | For storing extension settings (always stored locally in the browser, they are never synced) |
| `tabs`                    | To request tab URL's and other info |
| `webNavigation`           | To show browser notifications on install or update |
| `webRequest`              | For handling HTTP Basic Auth |
| `webRequestAuthProvider`  | For handling HTTP Basic Auth for Chromium based browsers |
| `webRequestBlocking`      | For handling HTTP Basic Auth |
| `http://*/*`              | To allow using Cipher Bridge on all websites |
| `https://*/*`             | To allow using Cipher Bridge on all websites |

## Protocol

Check [keepassxc-protocol](keepassxc-protocol.md) for the details of the
messaging protocol, which Cipher implements as KeePassXC does. Cipher adds
one unsolicited signal, `icon-color`, so the toolbar icon can follow the
color chosen in the application.

## Development

`tools/stage-manifest.py firefox` swaps in the Firefox manifest for loading
the tree unpacked; `--restore` puts the working one back. `npm run lint`
runs ESLint. `tools/generate-icons.py` regenerates every icon from the
artwork under `tools/artwork` and needs `rsvg-convert`.

### After merging from upstream

Upstream's manifests and translations name KeePassXC. Put Cipher Bridge's
names back with:

```
tools/rebrand-manifests.py
tools/rebrand-locales.py
```

Both can be run any number of times. `rebrand-locales.py` rewrites only the
product names in translated messages, and reports any ending attached to a
name that it does not know; add it to the tables in the script. Messages that
give credit to KeePassXC are listed there and left alone. `npm run lint` and
`npm test` fail if a translation names KeePassXC anywhere else.

`tools/package-xpi.py`, which `npm run build` runs for both browsers, is the
one way to package the extension. `build.js` is upstream's, unchanged to keep
merges easy, and not used: it names the packages after KeePassXC-Browser, and
pulls upstream's translations from Transifex, upstream's names included.

## Contributing

Bug reports and feature requests go to the
[issue tracker](https://github.com/steeb-k/cipher-browser/issues). See
[CONTRIBUTING](.github/CONTRIBUTING.md) for how pull requests and
translations are handled.

## Origins

Cipher Bridge is a fork of
[KeePassXC-Browser](https://github.com/keepassxreboot/keepassxc-browser) by
the KeePassXC Team, and keeps its history and its contributors' credits.
Licensed under the GPL-3.0; see [LICENSE](LICENSE).

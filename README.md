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

Chromium loads `cipher-bridge/` unpacked from `chrome://extensions` with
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
extension connects again when you load a page or switch to one, open the popup,
or next ask it to fill. It does not poll in the background: with Cipher not
running, pages start the proxy at most once in 15 seconds. A page loaded less
than that after the last try gets a single deferred attempt when the 15 seconds
are over, so it can show gray icons until then. If that attempt fails too,
nothing more happens until the next page. In Chromium the deferred attempt is
lost if the browser stops the extension's service worker first. The popup's
**Reload** button and **Reconnect** in the settings connect at once.

Global Auto-Type and the WebSocket connection of KeePassXC-Browser are not
included: Cipher supports neither.

## Saving logins

After a login form is submitted, a banner offers to save it, or to update the
saved one, on the page or on the one that follows. The form is read at the
moment it is submitted, so a server that answers at once does not lose it. A
form that is submitted before the extension has finished setting up the page,
or only by the page's own script without a button or a submit event, is not
noticed; *Save credentials* in the context menu covers those. Frames of another
site or subdomain are not offered for saving.

With Cipher locked or not running, it cannot be told yet if the login is new,
changed or saved, so the banner asks *Save this login to Cipher?* and has one
*Save* button. Pressing it has Cipher unlocked and waits up to two minutes; then
the login is saved as new, updated where one with that username is saved (with
the usual choice when the site has several), or reported as saved already. If
Cipher is not running, the banner says so and stays, to be pressed again once it
is. Unlocking Cipher yourself turns the banner into the usual one, or removes it
if the login is saved already. Without a username and with logins saved for the
site, *Save* leads to the usual banner too, as it could be for any of them.

The login is held for five minutes, and for another five from each press of
*Save*. The banner follows the tab, and names the site the login was entered on
where that is another one than the page shows. The login is saved for the site
it was entered on, and only entries of that one can be updated with it.

## Generating passwords

Cipher generates the password, with its own generator settings. Put the cursor
in a password field and choose *Generate password* from the context menu, or
press Alt+Shift+N (Control+Shift+N on macOS). The icon in
the fields is off by default: *Activate password generator icons* in the
settings adds a key to the password fields of forms.

The password goes into the field and, where there is one, into the field that
repeats it, not into the one for the current password. Other fields are left
alone. It is not filled in if it is longer than a field allows.

With Cipher locked, the extension asks it to unlock and fills the password once
it has; if it stays locked, nothing is generated and you are told to try again.
Without Cipher it says that it is not connected. A frame of another site or
subdomain gets no password, as its login could not be saved; open that page in
a tab of its own.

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

Check [protocol.md](protocol.md) for the details of the
messaging protocol, which Cipher implements as KeePassXC does. Cipher adds
one unsolicited signal, `icon-color`, so the toolbar icon can follow the
color chosen in the application.

## Development

`tools/stage-manifest.py firefox` swaps in the Firefox manifest for loading
the tree unpacked; `--restore` puts the working one back. `npm run lint`
runs ESLint and checks the translations and the file references.
`tools/generate-icons.py` regenerates every icon from the
artwork under `tools/artwork` and needs `rsvg-convert`.

### Merging from upstream

Upstream keeps the extension in `keepassxc-browser/`, this fork in
`cipher-bridge/`, and a few files have other names too. Git follows those
renames, so upstream's changes arrive in this fork's files. Names inside the
code are upstream's on purpose; do not rename them.

```
git remote add upstream https://github.com/keepassxreboot/keepassxc-browser  # once
git fetch upstream --tags
git -c merge.directoryRenames=true merge --no-commit <tag>
```

Without `merge.directoryRenames=true`, every file upstream added is reported as
a conflict. Even with it, a folder that is new upstream can stay behind under
`keepassxc-browser/`. Move what is left there:

```
git ls-files keepassxc-browser | while read -r file; do
    to="cipher-bridge/${file#keepassxc-browser/}"
    mkdir -p "$(dirname "$to")" && git mv "$file" "$to"
done
```

Then resolve the conflicts. Expect them in the manifests, `package.json`,
`package-lock.json` and `CHANGELOG`. A change to a file this fork has deleted,
such as `build.js`, is settled with `git rm`, and a conflict in an icon with
`git checkout --ours`, because `tools/generate-icons.py` draws those. In a
manifest it is safe to take upstream's side, for instance with
`git checkout --theirs dist`, and set the version. The first of these copies the
Firefox manifest to `cipher-bridge/manifest.json`, so a conflict there needs
nothing else, and the second puts back what this fork has changed:

```
npm run debug:firefox
tools/rebrand-manifests.py
tools/rebrand-locales.py
npm install
npm run lint
npm test
npm run build
tools/check-paths.py dist/*.xpi dist/*-chromium.zip
```

The two `rebrand` scripts can be run any number of times.
`rebrand-manifests.py` restores the identity, the shortcuts, the file names and
what this fork has added to or removed from the manifests, but leaves the
version to you. Whatever this fork adds to a manifest from now on has to be
added to that script too. Pages, stylesheets and scripts
that upstream adds still name files the old way; `npm run lint` lists each one.
`rebrand-locales.py` rewrites only the product names in translated messages,
and reports any ending attached to a name that it does not know; add it to the
tables in the script. Messages that give credit to KeePassXC are listed there
and left alone. `npm run lint` and `npm test` fail if a translation names
KeePassXC anywhere else.

`tools/package-xpi.py`, which `npm run build` runs for both browsers, is the
one way to package the extension.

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

#!/usr/bin/python3
# SPDX-License-Identifier: GPL-3.0-only
"""Apply Cipher Bridge identity to the extension manifests.

Every value changed here exists to keep this extension from colliding with a
KeePassXC-Browser install running side by side in the same browser:

  * the extension ID separates storage, permissions and the native host
    allowlist entry. Firefox takes the ID as written. Chromium derives it
    from a public key, which is why the Chromium manifests carry one: without
    it an unpacked extension gets an ID made from the directory it was loaded
    from, different on every machine, and Cipher could not allow it to start
    the native messaging host without being told the ID by hand;
  * the name distinguishes the two in about:addons and the toolbar, where it
    is also the button's tooltip;
  * the keyboard shortcuts must differ because a browser silently drops a
    duplicate suggested_key, which would break shortcuts in whichever
    extension happened to load second.
  * the author and homepage are shown in about:addons and are where a user
    goes to report a problem, so they must name this fork, not upstream.

A merge can also bring back what this fork has renamed, or drop what it has
added, without either being noticed until something does not work. So the files
renamed here are named by their new names again, the files added here are put
back on the lists they belong on, and the commands and permissions removed here
are removed again.

Re-runnable: applies cleanly to a freshly pulled upstream manifest.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

NAME = "Cipher Bridge"
EXTENSION_ID = "cipher-bridge@steeb-k.github.io"
AUTHOR = "steeb-k"

# Chromium's "key": the public half of the key pair the extension ID is
# derived from. It is not a secret. The ID it yields is
# lgagepfankgfhilohiffgajjgckgleih, which Cipher writes into the native
# messaging host manifest; the two have to change together. The private half
# is only needed to pack a .crx that keeps this ID, and is not in this
# repository.
CHROMIUM_KEY = (
    "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtGKZzGoi4nXY1ZHbs+6WGFE6wrI6"
    "zYfidmnILicYsSIyr31YM0kJ8s17ZlRqu2RCddzAQ76Z3SupgKLcBpStr3VccRL6labuYEO4"
    "YM/tI5gKIYieEkqzro5x/VEB3Ga0qMwKkLMXnbEzKF0JDGQQXM/ulaPrxf2heJYfW8mvrKx+"
    "dGIl/sDcZ8N+BOJG/7R+j/nFO/EPupvbY4+teSblxOKMbsvScFD/N8iXheSH1haBioZ326/Z"
    "bl6eccl8NLhlqUIZCPdXUGg4uHjbLlFlFxd8x16c+/QOL9lBk0XA6kIK0sixOZpe1/rVX8B5"
    "AYBf6sUtMRIh8R7jQsXkKEE2OwIDAQAB"
)

# What the extension collects, as addons.mozilla.org asks every new submission
# to declare: nothing.
DATA_COLLECTION = {"required": ["none"]}

# The oldest Firefox the package claims to support. 140 is the first release
# that understands data_collection_permissions, and the current ESR base, so
# anything older would be told it collects data it cannot read the declaration
# for. Upstream's own minimum is 115.
STRICT_MIN_VERSION = "140.0"
HOMEPAGE_URL = "https://github.com/steeb-k/cipher-browser"

MANIFESTS = [
    ROOT / "cipher-bridge" / "manifest.json",
    ROOT / "dist" / "manifest_firefox.json",
    ROOT / "dist" / "manifest_chromium.json",
]

# Deliberately clear of KeePassXC-Browser's Alt+Shift+U/I/O/G.
SHORTCUTS = {
    "fill_username_password": ("Alt+Shift+C", "MacCtrl+Shift+C"),
    "fill_password": ("Alt+Shift+V", "MacCtrl+Shift+V"),
    "fill_totp": ("Alt+Shift+B", "MacCtrl+Shift+B"),
    "show_password_generator": ("Alt+Shift+N", "MacCtrl+Shift+N"),
}


# Upstream's file names, and what this fork calls the same files
RENAMED = {
    "content/keepassxc-browser.js": "content/cipher-bridge.js",
    "icons/keepassxc.svg": "icons/cipher-bridge.svg",
    "icons/keepassxc_": "icons/cipher-bridge_",
}


# Added by this fork, and only named in the manifests: the content script that
# colors the icons in the fields, and what web pages have to be able to load.
CONTENT_SCRIPTS = ["content/cipher-icons.js"]
WEB_ACCESSIBLE = ["css/cipher-icons.css", "icons/field/*"]

# Global Auto-Type, and permissions that only code removed here made use of
REMOVED_COMMANDS = ["request_autotype"]
REMOVED_PERMISSIONS = ["cookies", "https://api.github.com/"]
DESCRIPTIONS = {"show_password_generator": "__MSG_contextMenuGeneratePassword__"}

# Chromium's schema for managed settings. Firefox does not know the key and warns about it; it takes managed
# settings from a native manifest instead.
CHROMIUM_ONLY_KEYS = ["storage"]


def renamed(value):
    if isinstance(value, str):
        for old, new in RENAMED.items():
            value = value.replace(old, new)
        return value
    if isinstance(value, dict):
        return {key: renamed(item) for key, item in value.items()}
    if isinstance(value, list):
        return [renamed(item) for item in value]
    return value


def restore(data: dict) -> list[str]:
    """Puts back the lists as this fork has them, whatever a merge made of them."""
    changes = []

    for entry in data.get("content_scripts", []):
        if "content/cipher-bridge.js" in entry.get("js", []):
            for script in CONTENT_SCRIPTS:
                if script not in entry["js"]:
                    entry["js"].append(script)
                    changes.append(script)

    # A plain list in Manifest V2, and lists for different pages in V3
    resources = data.get("web_accessible_resources", [])
    for group in [resources] if resources and isinstance(resources[0], str) else [
        entry["resources"] for entry in resources
    ]:
        if "icons/cipher-bridge.svg" in group:
            for resource in WEB_ACCESSIBLE:
                if resource not in group:
                    group.append(resource)
                    changes.append(resource)

    for command in REMOVED_COMMANDS:
        if data.get("commands", {}).pop(command, None):
            changes.append(f"without {command}")

    for key in ("permissions", "optional_permissions", "host_permissions"):
        for permission in REMOVED_PERMISSIONS:
            if permission in data.get(key, []):
                data[key].remove(permission)
                changes.append(f"without {permission}")

    if "browser_specific_settings" in data or "applications" in data:
        for key in CHROMIUM_ONLY_KEYS:
            if data.pop(key, None) is not None:
                changes.append(f"without {key}")

    for command, description in DESCRIPTIONS.items():
        entry = data.get("commands", {}).get(command)
        if entry and entry.get("description") != description:
            entry["description"] = description
            changes.append(f"commands.{command}.description")

    return changes


def rebrand(path: Path) -> list[str]:
    data = json.loads(path.read_text())
    changes = []

    if renamed(data) != data:
        data = renamed(data)
        changes.append("file names")

    changes += restore(data)

    if data.get("name") != NAME:
        data["name"] = NAME
        changes.append("name")

    # The toolbar tooltip. Manifest V2 calls the button browser_action.
    for button in ("action", "browser_action"):
        if button in data and data[button].get("default_title") != NAME:
            data[button]["default_title"] = NAME
            changes.append(f"{button}.default_title")

    # Shown in about:addons and the store listing, so they must not say
    # KeePassXC Team and point at keepassxreboot: those are upstream's, and
    # this is where users would go to report a problem.
    for key, value in (("author", AUTHOR), ("homepage_url", HOMEPAGE_URL)):
        if data.get(key) != value:
            data[key] = value
            changes.append(key)

    # Firefox settings live under browser_specific_settings. Upstream also
    # carries the older "applications" alias, which the linter flags as
    # overridden and which has nothing of its own to say once its
    # strict_min_version is carried over, so it is folded in and dropped.
    legacy = data.pop("applications", {}).get("gecko", {})
    if legacy:
        changes.append("applications")
    if legacy or "browser_specific_settings" in data:
        gecko = data.setdefault("browser_specific_settings", {}).setdefault("gecko", {})
        if gecko.get("id") != EXTENSION_ID:
            gecko["id"] = EXTENSION_ID
            changes.append("browser_specific_settings.gecko.id")
        if gecko.get("strict_min_version") != STRICT_MIN_VERSION:
            gecko["strict_min_version"] = STRICT_MIN_VERSION
            changes.append("browser_specific_settings.gecko.strict_min_version")
        # Required of every extension submitted to addons.mozilla.org since
        # November 2025. Nothing leaves the browser but the messages to the
        # native host on this machine, so there is nothing to declare.
        if gecko.get("data_collection_permissions") != DATA_COLLECTION:
            gecko["data_collection_permissions"] = DATA_COLLECTION
            changes.append("browser_specific_settings.gecko.data_collection_permissions")
    elif data.get("key") != CHROMIUM_KEY:
        # A manifest with no Firefox settings is a Chromium one.
        data["key"] = CHROMIUM_KEY
        changes.append("key")

    commands = data.get("commands", {})
    for command, (default, mac) in SHORTCUTS.items():
        entry = commands.get(command)
        if entry is None or "suggested_key" not in entry:
            continue
        if entry["suggested_key"].get("default") != default:
            entry["suggested_key"]["default"] = default
            if "mac" in entry["suggested_key"]:
                entry["suggested_key"]["mac"] = mac
            changes.append(f"commands.{command}")

    if changes:
        path.write_text(json.dumps(data, indent=4) + "\n")

    return changes


def main() -> int:
    missing = [p for p in MANIFESTS if not p.exists()]
    if missing:
        for p in missing:
            print(f"missing: {p}", file=sys.stderr)
        return 1

    for path in MANIFESTS:
        changes = rebrand(path)
        rel = path.relative_to(ROOT)
        print(f"{rel}: {', '.join(changes) if changes else 'already current'}")

    return 0


if __name__ == "__main__":
    sys.exit(main())

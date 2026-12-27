#!/usr/bin/python3
# SPDX-License-Identifier: GPL-3.0-only
"""Check that every file the extension names is in the package.

Reads the manifests, the pages, the stylesheets and the scripts, and fails if
one of them names a file the package does not hold, if nothing names a packaged
script or stylesheet, or if a packaged file is still called after KeePassXC. A file renamed here and still named the old way
by something merged from upstream fails quietly in a browser: a missing icon,
or a content script that never runs. Without arguments it also fails if a
merge left files in upstream's source directory.

    tools/check-paths.py                  # what tools/package-xpi.py would pack
    tools/check-paths.py PACKAGE...       # built .xpi or .zip files
"""

from __future__ import annotations

import importlib.util
import itertools
import json
import posixpath
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

FILE = r"\.(?:js|css|html|json|svg|png|woff2?|ttf|eot)"
# Third-party files name source maps and font formats that were never shipped
VENDORED = re.compile(r"\.min\.(js|css)$")
# In the manifest of the other browser only
NOT_NAMED = {"background/background_service.js", "background/offscreen.js", "offscreen/offscreen.js"}
UPSTREAM_FILE_NAME = re.compile(r"keepassxc", re.IGNORECASE)


def source_package(browser: str) -> dict[str, bytes]:
    spec = importlib.util.spec_from_file_location("package_xpi", ROOT / "tools" / "package-xpi.py")
    package = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(package)

    manifest = package.PACKAGES[browser][0]
    return {
        path.relative_to(package.SOURCE).as_posix():
            (manifest if path == package.WORKING_MANIFEST else path).read_bytes()
        for path in package.iter_files(package.SOURCE)
    }


def zip_package(path: Path) -> dict[str, bytes]:
    with zipfile.ZipFile(path) as archive:
        return {name: archive.read(name) for name in archive.namelist() if not name.endswith("/")}


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)


def resolve(reference: str, base: str) -> str | None:
    """The package path a reference in the file `base` means, if it is local."""
    reference = re.sub(r"^(chrome|moz|safari-web)-extension://__MSG_@@extension_id__", "", reference)
    reference = re.split(r"[?#]", reference)[0]
    if not reference or re.match(r"[a-zA-Z][\w+.-]*:|//", reference):
        return None
    if reference.startswith("/"):
        return posixpath.normpath(reference[1:])
    return posixpath.normpath(posixpath.join(posixpath.dirname(base), reference))


def script_values(files: dict[str, bytes]) -> dict[str, list[str]]:
    """The values the paths built by scripts are made of."""
    colors = re.search(r"ICON_COLORS = \[(.*?)\]", files["common/global.js"].decode(), re.DOTALL)
    themes = re.findall(r"'(\w+)'", colors[1]) if colors else []
    themes = sorted({*themes, "colored", "dark", "light"} - {"monochrome"})
    return {
        # browserAction.generateIconName
        "style": themes,
        "filetype": ["svg", "png"],
        "toolbar": ["icon_normal", "icon_locked", "icon_cross", "icon_bang"],
        # cipherIcons, in content/cipher-icons.js
        "theme": themes,
        "field": ["key", "totp", "unlock"],
        # browserAction.show
        "popup": ["popup", "popup_login", "popup_httpauth"],
    }


def script_references(name: str, text: str, values: dict[str, list[str]]):
    """Paths in string literals, and those given to getURL and importScripts."""
    found = []

    # Every literal that reads as a path to a file of ours. Scripts name files
    # from the root of the package, whichever directory they are in.
    ending = "(?:" + FILE + r"|\.\$\{filetype\})"
    found += [literal for _, literal in re.findall(r"""(['"`])([^'"`\n]*?""" + ending + r""")\1""", text)]
    # A bare name without a directory is a download or an example
    found = [literal for literal in found if "/" in literal]
    found += [literal for _, literal in re.findall(r"""getURL\(\s*(['"`])([^'"`\n]*)\1""", text)]

    # These are named from the directory of the script
    for scripts in re.findall(r"importScripts\((.*?)\)", text, re.DOTALL):
        for _, literal in re.findall(r"""(['"`])([^'"`\n]+)\1""", scripts):
            yield posixpath.normpath(posixpath.join(posixpath.dirname(name), literal))

    for reference in found:
        if not reference or re.match(r"[a-zA-Z][\w+.-]*:|//|\*", reference):
            continue

        holes = re.findall(r"\$\{([\w.]+)\}", reference)
        keys = ["toolbar" if h == "name" and "toolbar" in reference else
                "field" if h == "name" else
                "popup" if h == "popupData.popup" else h for h in holes]
        if any(key not in values for key in keys):
            yield reference  # reported as missing: teach script_values about it
            continue
        for combination in itertools.product(*(values[key] for key in keys)):
            path = reference
            for hole, value in zip(holes, combination):
                path = path.replace("${" + hole + "}", value, 1)
            yield path


def references(files: dict[str, bytes]):
    """(file naming it, package path) for everything the package names."""
    manifest = json.loads(files["manifest.json"])
    for value in strings(manifest):
        if re.search(FILE + "$", value) and not re.match(r"[a-z-]+:|\*", value):
            yield "manifest.json", value.lstrip("/")
    if "default_locale" in manifest:
        yield "manifest.json", f"_locales/{manifest['default_locale']}/messages.json"

    values = script_values(files)
    for name, data in files.items():
        if VENDORED.search(name) or not name.endswith((".html", ".css", ".js")):
            continue
        text = data.decode()
        if name.endswith(".html"):
            found = re.findall(r"""\s(?:src|href)\s*=\s*["']([^"']*)["']""", text)
            found = [resolve(item, name) for item in found]
        elif name.endswith(".css"):
            found = re.findall(r"""url\(\s*["']?([^"')]*)["']?\s*\)""", text)
            found += re.findall(r"""@import\s+["']([^"']*)["']""", text)
            found = [resolve(item, name) for item in found]
        else:
            found = [resolve("/" + item.lstrip("./"), name) for item in script_references(name, text, values)]

        for path in found:
            if path and path != ".":
                yield name, path


def check(label: str, files: dict[str, bytes]) -> int:
    problems = [f"{name} is named after upstream" for name in files if UPSTREAM_FILE_NAME.search(name)]
    seen = set(references(files))
    problems += [f"{source} names {path}, which is not in the package"
                 for source, path in sorted(seen) if path not in files]

    # A script that a merge has taken off its list would just never run
    named = {path for _, path in seen}
    problems += [f"nothing names {name}" for name in sorted(files)
                 if name.endswith((".js", ".css")) and name not in named and name not in NOT_NAMED]

    for problem in problems:
        print(f"{label}: {problem}", file=sys.stderr)
    if not problems:
        print(f"{label}: {len(files)} files, all {len(seen)} references found")
    return len(problems)


def main() -> int:
    if len(sys.argv) > 1:
        packages = [(path, zip_package(Path(path))) for path in sys.argv[1:]]
    else:
        packages = [(browser, source_package(browser)) for browser in ("firefox", "chromium")]

    problems = sum(check(label, files) for label, files in packages)

    if len(sys.argv) == 1:
        left = [path for path in (ROOT / "keepassxc-browser").rglob("*") if path.is_file()]
        for path in left:
            print(f"{path.relative_to(ROOT)} belongs under cipher-bridge/", file=sys.stderr)
        problems += len(left)

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())

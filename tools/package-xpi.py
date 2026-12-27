#!/usr/bin/python3
# SPDX-License-Identifier: GPL-3.0-only
"""Package Cipher Bridge for Firefox and Chromium.

Both packages are plain zips with manifest.json at the archive root: the
extension directory, with the manifest of the browser it is for.

    tools/package-xpi.py             -> dist/cipher-bridge-<version>.xpi
    tools/package-xpi.py chromium    -> dist/cipher-bridge-<version>-chromium.zip
    tools/package-xpi.py firefox chromium   (what `npm run build` does)
    tools/package-xpi.py --out FILE  -> write somewhere else

This takes the place of upstream's build.js, which this fork does not carry:
it shells out to `tar -a -cf out.zip` (GNU tar cannot create zip archives at
all; only bsdtar can), and pulls upstream's translations from Transifex, and
with them upstream's names.

Installing the XPI permanently needs a Firefox that accepts unsigned
add-ons; see the README.
"""

from __future__ import annotations

import argparse
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "cipher-bridge"
WORKING_MANIFEST = SOURCE / "manifest.json"
PACKAGES = {
    "firefox": (ROOT / "dist" / "manifest_firefox.json", "cipher-bridge-{version}.xpi"),
    "chromium": (ROOT / "dist" / "manifest_chromium.json", "cipher-bridge-{version}-chromium.zip"),
}

# Nothing here belongs in a shipped add-on.
# The tests are copied there while they run.
EXCLUDE_DIRS = {"__pycache__", ".git", "node_modules", "tests"}
EXCLUDE_SUFFIXES = {".pyc", ".map"}


def iter_files(base: Path):
    for path in sorted(base.rglob("*")):
        if path.is_dir():
            continue

        parts = path.relative_to(base).parts
        if any(part in EXCLUDE_DIRS for part in parts):
            continue
        if path.suffix in EXCLUDE_SUFFIXES:
            continue

        # Dotfiles, as web-ext excludes them. Signing leaves .amo-upload-uuid in
        # the source directory, and shipping it puts an AMO upload identifier
        # inside the add-on every user installs. Nothing the extension loads at
        # runtime is a dotfile, so excluding the lot is safe and stays safe as
        # more tooling drops its state here.
        if any(part.startswith(".") for part in parts):
            continue

        yield path


def package(browser: str, out: Path | None) -> None:
    source_manifest, name = PACKAGES[browser]
    manifest = json.loads(source_manifest.read_text())
    version = manifest.get("version", "0")
    gecko = manifest.get("browser_specific_settings", {}).get("gecko", {})

    out = out or (ROOT / "dist" / name.format(version=version))
    out.parent.mkdir(parents=True, exist_ok=True)

    count = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in iter_files(SOURCE):
            # The browser's own manifest in place of the working one, which
            # stays untouched
            source = source_manifest if path == WORKING_MANIFEST else path
            # Relative to SOURCE, so manifest.json lands at the archive
            # root. Nested one level down and Firefox rejects the file.
            archive.write(source, path.relative_to(SOURCE).as_posix())
            count += 1

    size = out.stat().st_size
    print(f"wrote {out}")
    print(f"  {count} files, {size / 1024:.0f} KiB")
    print(f"  name    {manifest.get('name')}")
    print(f"  version {version}")
    print(f"  id      {gecko.get('id', '(none)')}")
    print(f"  manifest_version {manifest.get('manifest_version')}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("browser", nargs="*", help="firefox (the default), chromium, or both")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    browsers = args.browser or ["firefox"]
    for browser in browsers:
        if browser not in PACKAGES:
            parser.error(f"unknown browser {browser}")
    if args.out and len(browsers) > 1:
        parser.error("--out takes a single browser")

    for browser in browsers:
        for required in (WORKING_MANIFEST, PACKAGES[browser][0]):
            if not required.exists():
                print(f"missing {required}", file=sys.stderr)
                return 1

        package(browser, args.out)

    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/python3
# SPDX-License-Identifier: GPL-3.0-only
"""Apply Cipher Bridge identity to the translated strings.

The translations are upstream's, and name upstream's products throughout. Only
the names are rewritten, and only in the text of messages:

  * the extension, KeePassXC-Browser, becomes Cipher Bridge, also where a
    translator put their own word for "browser" after the name;
  * the application, KeePassXC, becomes Cipher;
  * the native messaging program, keepassxc-proxy, becomes cipher-proxy.

Where a language attaches an ending to the name, the ending that fits the new
name is listed below, as endings follow the sound of the word they are on. An
ending that is not listed is left as it was and reported, to be looked at.

The messages in ATTRIBUTION name KeePassXC because they give credit to it, and
are left alone.

Re-runnable: applies cleanly to freshly merged upstream translations, and
changes nothing the second time.

    tools/rebrand-locales.py           # rewrite the locale files
    tools/rebrand-locales.py --check   # fail if upstream's names are left
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCALES = ROOT / "keepassxc-browser" / "_locales"

APPLICATION = "Cipher"
EXTENSION = "Cipher Bridge"
PROXY = "cipher-proxy"

# Messages that have to name upstream, by key, in every language.
ATTRIBUTION = {
    "optionsAboutForkStatement",  # "a modified fork of KeePassXC-Browser"
    "optionsAboutUpstream",  # heading of upstream's list of authors
}

# Any spelling of upstream's name, for the check. The rules below are expected
# to handle every one of these.
UPSTREAM_NAME = re.compile(r"kee[\s\-‐-―]?pass[\s\-‐-―]?xc|\bkpxc\b", re.IGNORECASE)

NAME = r"(?i:keepassxc)"
HYPHEN = r"[-‐‑‒–]"
BROWSER = NAME + HYPHEN + r"(?i:browser)"


def endings(stem: str, table: dict[str, str]):
    """A rule that swaps the name and a listed ending for a listed result."""
    alternatives = "|".join(map(re.escape, sorted(table, key=len, reverse=True)))
    return (rf"{stem}({alternatives})(?!\w)", lambda match: table[match[1]])


def hungarian_extension(match: re.Match) -> str:
    # "KeePassXC-böngésző" is the translated name of the extension. "Bridge"
    # ends in a silent e, so its endings are joined with a hyphen.
    table = {"": "", "höz": "-hez", "ből": "-ből", "ben": "-ben", "nek": "-nek", "t": "-et"}
    ending = match[1]
    return EXTENSION + table.get(ending, "-" + ending)


def hebrew_extension(match: re.Match) -> str:
    # "Browser-KeePassXC", with any one-letter words written onto its front
    return f"{match[1]}־{EXTENSION}" if match[1] else EXTENSION


# Applied before the general rules, in the order given.
LANGUAGE_RULES = {
    "de": [
        # The article belonged to "Browser". The new name is used without one.
        (r"\b(?:dem|den) " + BROWSER + r"(?![-\w])", EXTENSION),
        (r"\bzum " + BROWSER + r"(?![-\w])", "zu Cipher Bridge"),
        (r"\bbeim " + BROWSER + r"(?![-\w])", "bei Cipher Bridge"),
        # "er" was that "Browser" too
        (r"\bwenn er nur einen einzigen Eintrag erhält", "wenn es nur einen einzigen Eintrag gibt"),
        # German hyphenates a compound all the way through
        (BROWSER + r"-(?=\w)", "Cipher-Bridge-"),
    ],
    "et": [
        endings(BROWSER, {
            "-ga": "Cipher Bridge'iga",
            "-t": "Cipher Bridge'i",
            "-i": "Cipher Bridge'i",
            "i": "Cipher Bridge'i",
            "il": "Cipher Bridge'il",
        }),
        endings(NAME + "-", {"ga": "Cipheriga", "st": "Cipherist", "i": "Cipheri", "d": "Cipherit"}),
    ],
    "fi": [
        endings(BROWSER, {
            "in": "Cipher Bridgen",
            ":in": "Cipher Bridgen",
            "iin": "Cipher Bridgeen",
            "ista": "Cipher Bridgestä",
        }),
        endings(NAME + ":", {"n": "Cipherin", "hen": "Cipheriin", "lle": "Cipherille", "stä": "Cipheristä"}),
    ],
    "fr": [
        (NAME + r"-mandataire", PROXY),
    ],
    "he": [
        (r"([ובכלמשה]*)דפדפן־" + NAME, hebrew_extension),
        (NAME + r"דפדפן־", EXTENSION),
    ],
    "hu": [
        (NAME + HYPHEN + r"böngésző(\w*)", hungarian_extension),
        endings(NAME + "-", {"hez": "Cipherhez", "ből": "Cipherből", "vel": "Cipherrel", "t": "Ciphert"}),
    ],
    # "Bridge" and "Cipher" end in a vowel sound, as the names they replace
    # do, so the particles that follow stay right.
    "ko": [
        (NAME + HYPHEN + r"브라우저", EXTENSION),
    ],
    "la": [
        # Declined forms of the translated name; the new one is not declined
        (NAME + HYPHEN + r"Navi?a?gator(?:is|em)?", EXTENSION),
    ],
    "my": [
        (NAME + HYPHEN + r"ဘရောက်ဇာ", EXTENSION),
    ],
    "nl": [
        (BROWSER + r"pictogram", "Cipher Bridge-pictogram"),
    ],
    "sv": [
        (NAME + r":s(?!\w)", "Ciphers"),
    ],
    "tr": [
        (NAME + HYPHEN + r"Tarayıcı", EXTENSION),
    ],
}

GENERAL_RULES = [
    (NAME + HYPHEN + r"(?i:proxy)", PROXY),
    (BROWSER, EXTENSION),
    (NAME, APPLICATION),
]

# Languages that mark an ending on a name with a colon, apostrophe or hyphen
INFLECTING = {"et", "fi", "hu", "tr"}


def rewrite(locale: str, text: str) -> tuple[str, bool]:
    """Returns the rewritten text, and whether an ending in it needs a look."""
    unsure = False
    for pattern, replacement in LANGUAGE_RULES.get(locale, []):
        text = re.sub(pattern, replacement, text)

    # Whatever is still attached to a name now is not in the tables
    glued = r"(?:[A-Za-z]"
    if locale in INFLECTING:
        glued += r"|[:'’]\w|-\w{1,3}(?!\w)"
    glued += r")"
    for pattern, _ in GENERAL_RULES:
        if re.search(rf"(?:{pattern}){glued}", text):
            unsure = True

    for pattern, replacement in GENERAL_RULES:
        text = re.sub(pattern, replacement, text)

    return text, unsure


def texts(message: dict):
    """What of an entry is shown to the user."""
    yield message.get("message", "")
    for placeholder in message.get("placeholders", {}).values():
        yield placeholder.get("content", "")


def mentions(path: Path) -> list[str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return [
        key
        for key, message in data.items()
        if key not in ATTRIBUTION and any(UPSTREAM_NAME.search(text) for text in texts(message))
    ]


def rebrand(path: Path) -> tuple[list[str], list[str]]:
    """Returns the keys changed, and those of them to look at."""
    locale = path.parent.name
    source = path.read_bytes().decode("utf-8")
    data = json.loads(source)
    keys = iter(key for key, message in data.items() if "message" in message)
    changed: list[str] = []
    unsure: list[str] = []

    # Edited in place, to leave the layout and everything else as it was
    def replace(match: re.Match) -> str:
        key = next(keys)
        text = json.loads(match[2])
        if text != data[key]["message"]:
            raise ValueError(f"{path}: lost track at {key}")

        new, doubt = rewrite(locale, text)
        if key in ATTRIBUTION or new == text:
            return match[0]

        changed.append(key)
        if doubt:
            unsure.append(key)
        return match[1] + json.dumps(new, ensure_ascii=False)

    result = re.sub(r'("message"\s*:\s*)("(?:\\.|[^"\\])*")', replace, source)
    if changed:
        path.write_bytes(result.encode("utf-8"))

    return changed, unsure


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="change nothing; fail if upstream's names are left")
    parser.add_argument("--locales", type=Path, default=LOCALES, help="directory holding the locales")
    args = parser.parse_args()

    files = sorted(args.locales.glob("*/messages.json"))
    if not files:
        print(f"no locales in {args.locales}", file=sys.stderr)
        return 1

    if args.check:
        found = [(path.parent.name, key) for path in files for key in mentions(path)]
        for locale, key in found:
            print(f"{locale}: {key} names KeePassXC", file=sys.stderr)
        if found:
            print("run tools/rebrand-locales.py", file=sys.stderr)
            return 1

        print(f"{len(files)} locales name no upstream product")
        return 0

    for path in files:
        changed, unsure = rebrand(path)
        locale = path.parent.name
        print(f"{locale}: {len(changed)} changed" if changed else f"{locale}: already current")
        for key in unsure:
            print(f"{locale}: check the ending on the name in {key}", file=sys.stderr)

    left = [(path.parent.name, key) for path in files for key in mentions(path)]
    for locale, key in left:
        print(f"{locale}: {key} still names KeePassXC", file=sys.stderr)

    return 1 if left else 0


if __name__ == "__main__":
    sys.exit(main())

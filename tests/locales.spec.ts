import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(__dirname, '..');
const LOCALES = path.join(ROOT, 'keepassxc-browser', '_locales');
const script = (...args: string[]) => execFileSync('python3', [ path.join(ROOT, 'tools', 'rebrand-locales.py'), ...args ],
    { encoding: 'utf8', stdio: 'pipe' });

// A directory of locales holding only these messages
const locales = (files: Record<string, Record<string, string>>) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'locales-'));
    for (const [ locale, messages ] of Object.entries(files)) {
        fs.mkdirSync(path.join(directory, locale));
        const data = Object.fromEntries(Object.entries(messages).map(([ key, message ]) => [ key, { message } ]));
        fs.writeFileSync(path.join(directory, locale, 'messages.json'), JSON.stringify(data, null, 4));
    }

    const read = (locale: string) => Object.fromEntries(Object.entries(
        JSON.parse(fs.readFileSync(path.join(directory, locale, 'messages.json'), 'utf8')))
        .map(([ key, value ]: [ string, any ]) => [ key, value.message ]));
    return { directory, read };
};

test('No translation names an upstream product', async () => {
    expect(script('--check')).toContain('name no upstream product');
});

test('A translation that names upstream fails the check', async () => {
    const { directory } = locales({ de: { a: 'Mit KeePassXC verbinden' } });
    expect(() => script('--check', '--locales', directory)).toThrow(/de: a names KeePassXC/);
    fs.rmSync(directory, { recursive: true });
});

test('Product names are rewritten with the endings of each language', async () => {
    const { directory, read } = locales({
        de: { a: 'Mit dem KeePassXC-Browser und der KeePassXC-Version', b: 'KeePassXC-Browser-Symbol' },
        fi: { a: 'KeePassXC:hen ja KeePassXC-Browserin', b: 'KeePassXC-integraatio' },
        he: { a: 'לדפדפן־KeePassXC ול־KeePassXC', b: 'KeePassXCדפדפן־ מנסה' },
        hu: { a: 'a KeePassXC-böngészőhöz és a KeePassXC-vel', b: '"keepassxc-proxy"\n$1 $PLACE$' },
        en: { optionsAboutUpstream: 'KeePassXC-Browser, by', b: 'KeePassXC–Browser, KeepassXC' },
    });
    script('--locales', directory);

    expect(read('de')).toEqual({ a: 'Mit Cipher Bridge und der Cipher-Version', b: 'Cipher-Bridge-Symbol' });
    expect(read('fi')).toEqual({ a: 'Cipheriin ja Cipher Bridgen', b: 'Cipher-integraatio' });
    expect(read('he')).toEqual({ a: 'ל־Cipher Bridge ול־Cipher', b: 'Cipher Bridge מנסה' });
    expect(read('hu')).toEqual({ a: 'a Cipher Bridge-hez és a Cipherrel', b: '"cipher-proxy"\n$1 $PLACE$' });
    expect(read('en')).toEqual({ optionsAboutUpstream: 'KeePassXC-Browser, by', b: 'Cipher Bridge, Cipher' });

    // A second run changes nothing
    const before = read('he');
    expect(script('--locales', directory)).not.toContain('changed');
    expect(read('he')).toEqual(before);
    fs.rmSync(directory, { recursive: true });
});

test('The license is part of the extension', () => {
    const root = path.join(__dirname, '..');
    expect(fs.readFileSync(path.join(root, 'keepassxc-browser', 'LICENSE'), 'utf8'))
        .toBe(fs.readFileSync(path.join(root, 'LICENSE'), 'utf8'));
});

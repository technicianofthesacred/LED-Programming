#!/usr/bin/env node
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Studio fonts, self-hosted so the card's own page works with no internet.
// Output names are neutral (ui-sans / ui-mono) so a future font swap edits
// only this list and public/fonts/local-fonts.css.
const projectDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const destination = resolve(projectDirectory, 'public', 'fonts');
const files = [
  ['node_modules/@fontsource-variable/hanken-grotesk/files/hanken-grotesk-latin-wght-normal.woff2', 'ui-sans-latin.woff2'],
  ['node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2', 'ui-mono-400.woff2'],
  ['node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2', 'ui-mono-500.woff2'],
  ['node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-600-normal.woff2', 'ui-mono-600.woff2'],
];

await mkdir(destination, { recursive: true });
for (const [source, name] of files) await copyFile(resolve(projectDirectory, source), resolve(destination, name));

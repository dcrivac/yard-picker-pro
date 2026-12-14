// Copies the public static pages from the repo root into ./public for Workers
// static assets. This is an allowlist on purpose: the repo root also holds
// PHP files and internal notes that must never be served.
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(here, '..', 'public');
const FILES = [
  'index.html', 'yp2.html', 'pull-list.html', 'privacy.html', 'terms.html', 'sitemap.xml', 'robots.txt',
  'favicon.ico', 'icon.svg', 'apple-touch-icon.png', 'manifest.webmanifest',
  'og-image.png', // link-preview image named in each page's og:image tag
];
// Home-screen icons named in manifest.webmanifest.
const DIRS = ['icons'];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of FILES) cpSync(join(root, f), join(out, f));
for (const d of DIRS) cpSync(join(root, d), join(out, d), { recursive: true });
// Same no-cache rule the old .htaccess set for HTML.
writeFileSync(join(out, '_headers'), '/*.html\n  Cache-Control: no-cache, no-store, must-revalidate\n/\n  Cache-Control: no-cache, no-store, must-revalidate\n');
console.log('copied', FILES.length, 'files and', DIRS.length, 'folder to public/');

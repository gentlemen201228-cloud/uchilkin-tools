/* Каталог сайта из фактически загруженных книг.

   Берёт манифест импорта, оставляет только те книги, чьи PDF уже лежат
   в приватном датасете Hugging Face, и пишет server/src/catalog-manifest.ts
   в репозиторий сайта. Запускается в GitHub Actions, устройство владельца
   не нужно.

   Переменные: HF_TOKEN, HF_CATALOG_REPO, SPISHI_REPO, SPISHI_TOKEN,
   SPISHI_BRANCH. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isPopularBook } from '../catalog-import/popular.mjs';

const HF_REPO = String(process.env.HF_CATALOG_REPO || 'Boris20128/uchilkin-catalog').trim();
const HF_TOKEN = String(process.env.HF_TOKEN || '').trim();
const SPISHI_REPO = String(process.env.SPISHI_REPO || 'gentlemen201228-cloud/uchilkin').trim();
const SPISHI_TOKEN = String(process.env.SPISHI_TOKEN || '').trim();
const SPISHI_BRANCH = String(process.env.SPISHI_BRANCH || 'main').trim();
// Локальная копия сайта: записать файл без git-пуша (удобно с устройства).
const SPISHI_DIR = String(process.env.SPISHI_DIR || '').trim();

const q = (value) => JSON.stringify(String(value ?? ''));

function log(message) {
  console.log(`[manifest] ${message}`);
}

async function hfBooks() {
  const have = new Set();
  let url = `https://huggingface.co/api/datasets/${HF_REPO}/tree/main/catalog?recursive=false&limit=1000`;
  while (url) {
    const res = await fetch(url, { headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {} });
    if (!res.ok) throw new Error(`HF tree: HTTP ${res.status}`);
    const page = await res.json();
    if (!Array.isArray(page)) break;
    for (const file of page) {
      if (file.path.endsWith('.pdf')) have.add(file.path.split('/').pop().replace(/\.pdf$/, ''));
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
    url = next ? next[1] : '';
  }
  return have;
}

function render(books) {
  const lines = [
    '/* Полный каталог учебников 1–11 классов.',
    '   Сгенерирован из tools/catalog-import/manifest.json: один источник правды',
    '   для бота, сайта и импорта. В список попадают книги, уже загруженные',
    '   в приватный датасет Hugging Face. */',
    '',
    'export interface CatalogManifestBook {',
    '  id: string;',
    '  subject: string;',
    '  grade: number;',
    '  title: string;',
    '  author: string;',
    '  year: number | null;',
    '  popular: number;',
    '  cover_url: string;',
    '  pages: number;',
    '}',
    '',
    'export const CATALOG_MANIFEST: CatalogManifestBook[] = [',
  ];
  // Тот же порядок, что в боте: популярные авторские линии, затем свежие
  // издания, затем по названию.
  const rows = books
    .map((b) => ({
      b,
      popular: isPopularBook(b),
      year: Number(b.year) || 0,
    }))
    .sort(
      (a, z) =>
        z.popular - a.popular ||
        z.year - a.year ||
        String(a.b.title || '').localeCompare(String(z.b.title || ''), 'ru'),
    );
  for (const { b, popular, year } of rows) {
    const author = String(b.authors || '').trim() || String(b.title || '').split(' - ')[1]?.trim() || '';
    const cover = b.id
      ? `https://catalog.uchilkin.online/covers/${encodeURIComponent(b.id)}.jpg?v=3`
      : b.cover || '';
    lines.push(
      `  { id: ${q(b.id)}, subject: ${q(b.subject)}, grade: ${Number(b.grade) || 0}, title: ${q(b.title)}, author: ${q(author)}, year: ${year || 'null'}, popular: ${popular}, cover_url: ${q(cover)}, pages: 0 },`,
    );
  }
  lines.push('];', '');
  return lines.join('\n');
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function main() {
  if (!HF_TOKEN) throw new Error('нет HF_TOKEN');
  if (!SPISHI_TOKEN && !SPISHI_DIR) throw new Error('нет SPISHI_TOKEN');

  const manifest = JSON.parse(fs.readFileSync('tools/catalog-import/manifest.json', 'utf8'));
  const have = await hfBooks();
  const books = manifest.filter((b) => have.has(b.id));
  log(`в манифесте: ${manifest.length}, в HF: ${have.size}, в каталоге сайта: ${books.length}`);

  if (SPISHI_DIR) {
    const out = path.join(SPISHI_DIR, 'server/src/catalog-manifest.ts');
    const next = render(books);
    const prev = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
    if (prev === next) {
      log('каталог сайта уже актуален');
      return;
    }
    fs.writeFileSync(out, next);
    log(`каталог записан: ${out} (${books.length} книг)`);
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-site-'));
  const repoDir = path.join(work, 'site');
  const remote = `https://x-access-token:${SPISHI_TOKEN}@github.com/${SPISHI_REPO}.git`;
  try {
    git(['clone', '--depth', '1', '--branch', SPISHI_BRANCH, remote, repoDir], work);
    const out = path.join(repoDir, 'server/src/catalog-manifest.ts');
    const next = render(books);
    const prev = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
    if (prev === next) {
      log('каталог сайта уже актуален');
      return;
    }
    fs.writeFileSync(out, next);
    git(['config', 'user.name', 'uchilkin-bot'], repoDir);
    git(['config', 'user.email', 'bot@uchilkin.online'], repoDir);
    git(['add', 'server/src/catalog-manifest.ts'], repoDir);
    git(['commit', '-m', `Каталог сайта: ${books.length} учебников`], repoDir);
    git(['push', 'origin', `HEAD:${SPISHI_BRANCH}`], repoDir);
    log(`сайт обновлён: ${books.length} книг`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[manifest] фатально: ${err?.stack || err}`);
  process.exit(1);
});

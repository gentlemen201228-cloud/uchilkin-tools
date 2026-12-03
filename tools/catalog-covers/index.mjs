/* Обложки учебников для каталога.

   Скачивает обложки с so.11klasov.net через Cloudflare Worker (иначе источник
   быстро отвечает 429), приводит к JPEG и кладёт в приватный HF:
   catalog/covers/<id>.jpg. Наружу их отдаёт Worker по адресу
   https://catalog.uchilkin.online/covers/<id>.jpg.

   Запуск в GitHub Actions: node tools/catalog-covers/index.mjs
   Переменные: HF_TOKEN, HF_CATALOG_REPO, CATALOG_PROXY_KEY, CATALOG_WORKER,
   MANIFEST, LIMIT, IDS, FORCE. */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const HF_REPO = String(process.env.HF_CATALOG_REPO || 'Boris20128/uchilkin-catalog').trim();
const HF_TOKEN = String(process.env.HF_TOKEN || '').trim();
const WORKER = String(process.env.CATALOG_WORKER || 'https://catalog.uchilkin.online')
  .trim()
  .replace(/\/+$/, '');
const PROXY_KEY = String(process.env.CATALOG_PROXY_KEY || '').trim();
const FROM = String(process.env.FROM || 'source').trim().toLowerCase();
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const MANIFEST = String(
  process.env.MANIFEST || path.resolve('tools/catalog-import/manifest.json'),
).trim();
const LIMIT = Math.max(0, Number(process.env.LIMIT) || 0);
const FORCE = String(process.env.FORCE || '') === 'true';
const IDS = new Set(
  String(process.env.IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),
);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'covers-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  console.log(`[covers] ${message}`);
}

function viaWorker(url) {
  return `${WORKER}/dl?u=${encodeURIComponent(url)}&key=${encodeURIComponent(PROXY_KEY)}&mode=bytes`;
}

async function fetchBytes(url) {
  const worker = FROM === 'worker';
  const res = await fetch(worker ? viaWorker(url) : url, {
    signal: AbortSignal.timeout(90_000),
    headers: worker
      ? {}
      : {
          Referer: 'https://so.11klasov.net/',
          'User-Agent': UA,
          Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
        },
    redirect: 'follow',
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
}

async function downloadCover(book, dest) {
  const urls = [book.cover, String(book.cover || '').replace('/uploads/mini/full/', '/uploads/mini/shortstory/')];
  let last;
  for (const url of urls) {
    if (!url) continue;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const bytes = await fetchBytes(url);
        if (bytes.length < 800) throw new Error(`мало байт: ${bytes.length}`);
        fs.writeFileSync(dest, bytes);
        return bytes.length;
      } catch (err) {
        last = err;
        if (err.status === 404) break;
        if (err.status === 429 && attempt < 3) {
          const wait = 60_000 + Math.random() * 60_000;
          log(`429 на обложке ${book.id} — пауза ${Math.round(wait / 1000)} с`);
          await sleep(wait);
          continue;
        }
        if (attempt < 3) await sleep(2000 * (attempt + 1));
      }
    }
  }
  throw last || new Error('обложка не скачалась');
}

function convertAll(srcDir, outDir) {
  const py = `
import os, sys
from PIL import Image
src, out = sys.argv[1], sys.argv[2]
ok = bad = 0
for name in sorted(os.listdir(src)):
    p = os.path.join(src, name)
    if not os.path.isfile(p):
        continue
    ident = os.path.splitext(name)[0]
    try:
        im = Image.open(p)
        im.load()
        if im.mode in ('RGBA', 'LA', 'P'):
            bg = Image.new('RGB', im.size, (255, 255, 255))
            im = im.convert('RGBA')
            bg.paste(im, mask=im.split()[-1])
            im = bg
        else:
            im = im.convert('RGB')
        im.thumbnail((600, 800), Image.LANCZOS)
        im.save(os.path.join(out, ident + '.jpg'), 'JPEG', quality=82, optimize=True)
        ok += 1
    except Exception as e:
        bad += 1
        print('bad', name, e)
print('конвертировано:', ok, 'ошибок:', bad)
`;
  log(execFileSync('python3', ['-c', py, srcDir, outDir], { encoding: 'utf8' }).trim());
}

async function listUploaded() {
  let url = `https://huggingface.co/api/datasets/${HF_REPO}/tree/main/catalog/covers?recursive=false&limit=1000`;
  const done = new Set();
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${HF_TOKEN}` } });
    if (!res.ok) throw new Error(`HF tree: HTTP ${res.status}`);
    const page = await res.json();
    if (!Array.isArray(page)) break;
    for (const file of page) {
      if (file.path.endsWith('.jpg')) done.add(path.basename(file.path, '.jpg'));
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
    url = next ? next[1] : '';
  }
  return done;
}

function retryDelayMs(res, text) {
  const header = Number(res.headers.get('retry-after')) || 0;
  if (header > 0) return Math.min(header, 240) * 1000 + 5000;
  const hours = /in about\s+(\d+)\s+hour/i.exec(text);
  if (hours) return Math.min(Number(hours[1]), 2) * 3_600_000 + 30_000;
  const minutes = /in about\s+(\d+)\s+minute/i.exec(text);
  if (minutes) return Math.min(Number(minutes[1]), 60) * 60_000 + 30_000;
  return res.status === 429 ? 120_000 : 3000;
}

async function uploadBatch(files) {
  const lines = [JSON.stringify({ key: 'header', value: { summary: `Обложки: ${files.length} шт.` } })];
  for (const file of files) {
    lines.push(
      JSON.stringify({
        key: 'file',
        value: {
          path: `catalog/covers/${path.basename(file)}`,
          encoding: 'base64',
          content: fs.readFileSync(file).toString('base64'),
        },
      }),
    );
  }
  const body = `${lines.join('\n')}\n`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const res = await fetch(`https://huggingface.co/api/datasets/${HF_REPO}/commit/main`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${HF_TOKEN}`,
        'Content-Type': 'application/x-ndjson',
        'User-Agent': 'uchilkin-covers/2',
      },
      body,
      signal: AbortSignal.timeout(300_000),
    });
    const text = await res.text();
    if (res.ok) return;
    if (res.status === 401 || res.status === 403) throw new Error(`HF ${res.status}: ${text.slice(0, 150)}`);
    const wait = Math.min(retryDelayMs(res, text), 240_000);
    log(`HF занят (${res.status}) — пауза ${Math.round(wait / 1000)} с`);
    await sleep(wait);
  }
  throw new Error('HF не принял обложки');
}

async function main() {
  if (!HF_TOKEN) throw new Error('нет HF_TOKEN');
  if (FROM === 'worker' && !PROXY_KEY) throw new Error('нет CATALOG_PROXY_KEY');

  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const already = FORCE ? new Set() : await listUploaded();
  let todo = manifest.filter((book) => IDS.size === 0 || IDS.has(book.id));
  if (!FORCE) todo = todo.filter((book) => !already.has(book.id));
  if (LIMIT) todo = todo.slice(0, LIMIT);
  log(`в манифесте: ${manifest.length}, уже в HF: ${already.size}, к загрузке: ${todo.length}`);
  if (!todo.length) return;

  const src = path.join(TMP, 'src');
  const out = path.join(TMP, 'out');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(out, { recursive: true });

  let downloaded = 0;
  let failed = 0;
  const queue = [...todo];
  async function worker() {
    while (queue.length) {
      const book = queue.shift();
      try {
        await downloadCover(book, path.join(src, `${book.id}.img`));
        downloaded += 1;
      } catch (err) {
        failed += 1;
        log(`${book.id}: нет обложки — ${String(err?.message || err).slice(0, 120)}`);
      }
      if (downloaded % 100 === 0 && downloaded) log(`скачано ${downloaded}/${todo.length}`);
    }
  }
  await Promise.all(Array.from({ length: 4 }, () => worker()));
  log(`скачано: ${downloaded}, ошибок: ${failed}`);

  convertAll(src, out);

  const files = fs.readdirSync(out).filter((name) => name.endsWith('.jpg'));
  const batchSize = 40;
  let uploaded = 0;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = files.slice(i, i + batchSize).map((name) => path.join(out, name));
    await uploadBatch(batch);
    uploaded += batch.length;
    log(`загружено ${uploaded}/${files.length}`);
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  log('готово');
}

main().catch((err) => {
  console.error('фатально:', err?.stack || err);
  process.exit(1);
});

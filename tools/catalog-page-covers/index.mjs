/* Обложки из первой страницы PDF.

   Старые обложки с so.11klasov.net — миниатюры 186×250, в Telegram они
   выглядят размытыми. Здесь берём первую страницу самого PDF из приватного
   HF-датасета: Worker отдаёт файл по Range, из него достаётся готовый JPEG
   страницы (без рендера всего PDF), Pillow приводит к 700×1000 и кладёт
   в catalog/covers/<id>.jpg — туда же, откуда бот и сайт уже берут обложки.

   Книги, у которых первая страница не похожа на обложку (ландшафтный скан,
   скриншот просмотрщика, слишком мелкая картинка), пропускаются: у них
   остаётся прежняя обложка, чтобы не стало хуже.

   Запуск в GitHub Actions: node tools/catalog-page-covers/index.mjs
   Переменные: HF_TOKEN, HF_CATALOG_REPO, CATALOG_WORKER, LIMIT, IDS,
   FORCE, DRY_RUN, BATCH. */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fetchPdfFile } from './lib/pdf-page.mjs';

const HF_REPO = String(process.env.HF_CATALOG_REPO || 'Boris20128/uchilkin-catalog').trim();
const HF_TOKEN = String(process.env.HF_TOKEN || '').trim();
const WORKER = String(process.env.CATALOG_WORKER || 'https://catalog.uchilkin.online')
  .trim()
  .replace(/\/+$/, '');
const LIMIT = Math.max(0, Number(process.env.LIMIT) || 0);
const BATCH = Math.max(1, Math.min(80, Number(process.env.BATCH) || 40));
const FORCE = String(process.env.FORCE || '') === 'true';
const DRY_RUN = String(process.env.DRY_RUN || '') === 'true';
const IDS = new Set(
  String(process.env.IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),
);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'page-covers-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Один зависший Range-запрос не должен останавливать всю пачку. */
async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`таймаут ${label}`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function log(message) {
  console.log(`[page-covers] ${message}`);
}

async function hfFetch(url, options = {}, attempts = 6) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(180_000),
      });
      if (res.ok || res.status === 404) return res;
      if (res.status === 401 || res.status === 403) {
        throw new Error(`HF ${res.status}: ${(await res.text()).slice(0, 150)}`);
      }
      last = res;
    } catch (err) {
      last = err;
    }
    const wait = Math.min(120_000, 3000 * 2 ** attempt);
    log(`HF/Worker занят — пауза ${Math.round(wait / 1000)} с`);
    await sleep(wait);
  }
  throw last instanceof Error ? last : new Error(`HF HTTP ${last?.status}`);
}

async function listPdfs() {
  let url = `https://huggingface.co/api/datasets/${HF_REPO}/tree/main/catalog?recursive=false&limit=1000`;
  const ids = [];
  while (url) {
    const res = await hfFetch(url, { headers: { Authorization: `Bearer ${HF_TOKEN}` } });
    const page = await res.json();
    if (!Array.isArray(page)) break;
    for (const file of page) {
      if (file.path.endsWith('.pdf')) ids.push(path.basename(file.path, '.pdf'));
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
    url = next ? next[1] : '';
  }
  return ids.sort();
}

async function readMarker() {
  const empty = { done: [], failed: [] };
  if (FORCE) return empty;
  const res = await hfFetch(
    `https://huggingface.co/datasets/${HF_REPO}/resolve/main/catalog/page-covers.json`,
    { headers: { Authorization: `Bearer ${HF_TOKEN}` } },
  );
  if (res.status === 404) return empty;
  try {
    const data = await res.json();
    return {
      done: Array.isArray(data?.done) ? data.done : [],
      failed: Array.isArray(data?.failed) ? data.failed : [],
    };
  } catch {
    return empty;
  }
}

function convertBatch(srcDir, outDir) {
  const py = `
import os, sys
from PIL import Image
src, out = sys.argv[1], sys.argv[2]
for name in sorted(os.listdir(src)):
    p = os.path.join(src, name)
    if not os.path.isfile(p):
        continue
    ident = os.path.splitext(name)[0]
    try:
        im = Image.open(p)
        im.load()
        w, h = im.size
        # Обложка — вертикальная картинка. Ландшафтные сканы, скриншоты
        # просмотрщика и слишком мелкие страницы оставляем со старой обложкой.
        if h < 400 or w < 260 or not (0.5 <= w / h <= 0.95):
            print('skip', ident, f'{w}x{h}')
            continue
        if im.mode in ('RGBA', 'LA', 'P'):
            bg = Image.new('RGB', im.size, (255, 255, 255))
            im = im.convert('RGBA')
            bg.paste(im, mask=im.split()[-1])
            im = bg
        else:
            im = im.convert('RGB')
        im.thumbnail((700, 1000), Image.LANCZOS)
        im.save(os.path.join(out, ident + '.jpg'), 'JPEG', quality=84, optimize=True)
        print('ok', ident, f'{w}x{h}', f'{im.size[0]}x{im.size[1]}')
    except Exception as e:
        print('skip', ident, 'error', str(e)[:80])
`;
  const text = execFileSync('python3', ['-c', py, srcDir, outDir], { encoding: 'utf8' });
  const done = [];
  const skipped = [];
  for (const line of text.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'ok') done.push(parts[1]);
    else if (parts[0] === 'skip') skipped.push(parts[1]);
  }
  return { done, skipped };
}

async function uploadBatch(files, marker) {
  const lines = [
    JSON.stringify({
      key: 'header',
      value: { summary: `Обложки со страниц PDF: ${files.length} шт.` },
    }),
  ];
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
  lines.push(
    JSON.stringify({
      key: 'file',
      value: {
        path: 'catalog/page-covers.json',
        encoding: 'base64',
        content: Buffer.from(JSON.stringify(marker)).toString('base64'),
      },
    }),
  );
  const body = `${lines.join('\n')}\n`;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let res;
    try {
      res = await fetch(`https://huggingface.co/api/datasets/${HF_REPO}/commit/main`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${HF_TOKEN}`,
          'Content-Type': 'application/x-ndjson',
          'User-Agent': 'uchilkin-page-covers/1',
        },
        body,
        signal: AbortSignal.timeout(300_000),
      });
    } catch (err) {
      log(`HF не ответил (${String(err?.message || err).slice(0, 80)}) — повтор`);
      await sleep(15_000);
      continue;
    }
    const text = await res.text();
    if (res.ok) return;
    if (res.status === 401 || res.status === 403) {
      throw new Error(`HF ${res.status}: ${text.slice(0, 150)}`);
    }
    // 400 — ошибка в самом коммите (например, битый base64), повторять
    // её бессмысленно: восемь пауз по четыре минуты только тянут запуск.
    if (res.status !== 429 && res.status < 500) {
      throw new Error(`HF ${res.status}: ${text.slice(0, 400)}`);
    }
    const header = Number(res.headers.get('retry-after')) || 0;
    const wait = Math.min(240_000, header ? header * 1000 + 5000 : 10_000 * 2 ** attempt);
    log(`HF занят (${res.status}) — пауза ${Math.round(wait / 1000)} с`);
    await sleep(wait);
  }
  throw new Error('HF не принял обложки');
}

async function main() {
  if (!HF_TOKEN) throw new Error('нет HF_TOKEN');
  const all = await listPdfs();
  const marker = await readMarker();
  const known = new Set([...marker.done, ...marker.failed]);
  let todo = all.filter((id) => IDS.size === 0 || IDS.has(id));
  if (!FORCE) todo = todo.filter((id) => !known.has(id));
  if (LIMIT) todo = todo.slice(0, LIMIT);
  log(`PDF: ${all.length}, уже обработано: ${known.size}, в работе: ${todo.length}`);
  if (!todo.length) return;

  const src = path.join(TMP, 'src');
  const out = path.join(TMP, 'out');
  let uploaded = 0;
  let skipped = 0;
  let failed = 0;

  for (let start = 0; start < todo.length; start += BATCH) {
    const batch = todo.slice(start, start + BATCH);
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(out, { recursive: true });

    const queue = [...batch];
    async function worker() {
      while (queue.length) {
        const id = queue.shift();
        try {
          const file = await withTimeout(
            fetchPdfFile(`${WORKER}/catalog/${encodeURIComponent(id)}.pdf`),
            90_000,
            id,
          );
          if (!file) {
            // Сеть/Worker не отдали файл: не помечаем навсегда, попробуем позже.
            failed += 1;
            log(`${id}: PDF не открылся — оставляю на следующий запуск`);
            continue;
          }
          const dataUrl = await withTimeout(file.pageDataUrl(1), 60_000, id);
          if (!dataUrl) {
            // Картинки на первой странице нет (JPX/шифрование): старая обложка.
            marker.failed.push(id);
            skipped += 1;
            log(`${id}: на первой странице нет картинки`);
            continue;
          }
          fs.writeFileSync(
            path.join(src, `${id}.img`),
            Buffer.from(dataUrl.replace(/^data:[^,]*,/, ''), 'base64'),
          );
          log(`${id}: страница получена`);
        } catch (err) {
          failed += 1;
          log(`${id}: ${String(err?.message || err).slice(0, 120)}`);
        }
      }
    }
    await Promise.all(Array.from({ length: 3 }, () => worker()));

    const converted = convertBatch(src, out);
    marker.done.push(...converted.done);
    marker.failed.push(...converted.skipped);
    skipped += converted.skipped.length;
    const files = fs.readdirSync(out).filter((name) => name.endsWith('.jpg')).map((name) => path.join(out, name));

    if (DRY_RUN) {
      log(`[dry-run] готово ${converted.done.length}, пропущено ${converted.skipped.length}`);
      continue;
    }
    if (files.length) {
      await uploadBatch(files, marker);
      uploaded += files.length;
      log(`загружено ${uploaded}, пропущено ${skipped}, ошибок ${failed}`);
    } else {
      log(`пачка без новых обложек: пропущено ${skipped}, ошибок ${failed}`);
    }
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  log(`готово: загружено ${uploaded}, пропущено ${skipped}, ошибок ${failed}`);
}

main().catch((err) => {
  console.error('фатально:', err?.stack || err);
  process.exit(1);
});

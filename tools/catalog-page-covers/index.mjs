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
import { uploadFiles } from '@huggingface/hub';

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
from collections import defaultdict
from PIL import Image, ImageFile, ImageFilter, ImageStat
# Часть сканов — JPEG 2000 с обрезанным хвостом: Pillow иначе откажется.
ImageFile.LOAD_TRUNCATED_IMAGES = True
src, out = sys.argv[1], sys.argv[2]

# У одной страницы может быть несколько картинок: логотип, колонтитул,
# собственно скан. Группируем по книге и берём самый крупный подходящий
# фрагмент — обычно это и есть обложка.
def looks_like_cover(im):
    # Обложка — цветная или залитая фоном до краёв. Титульный лист, оглавление
    # и разворот с текстом почти белые по краям и почти без цвета, поэтому
    # для них оставляем прежнюю миниатюру с источника.
    small = im.convert('RGB')
    small.thumbnail((300, 420))
    w, h = small.size
    px = small.load()
    bw = max(2, int(w * 0.06))
    bh = max(2, int(h * 0.06))
    nonwhite = total = 0
    for y in range(h):
        if y < bh or y >= h - bh:
            xs = range(w)
        else:
            xs = list(range(bw)) + list(range(w - bw, w))
        for x in xs:
            r, g, b = px[x, y]
            total += 1
            if not (r > 235 and g > 235 and b > 235):
                nonwhite += 1
    border = nonwhite / max(1, total)
    colorful = sampled = 0
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            r, g, b = px[x, y]
            sampled += 1
            if max(r, g, b) - min(r, g, b) > 45 and max(r, g, b) > 70:
                colorful += 1
    color = colorful / max(1, sampled)
    if color < 0.03 and border < 0.30:
        return False
    # Фотография экрана или ровный градиент без текста: мало резких границ.
    gray = small.convert('L')
    edges = gray.filter(ImageFilter.FIND_EDGES)
    edge_px = list(edges.getdata())
    edge = sum(1 for v in edge_px if v > 50) / max(1, len(edge_px))
    return edge >= 0.03

groups = defaultdict(list)
for name in sorted(os.listdir(src)):
    p = os.path.join(src, name)
    if os.path.isfile(p):
        groups[name.split('__')[0].rsplit('.', 1)[0]].append(p)

for ident, paths in sorted(groups.items()):
    best = None
    for p in paths:
        try:
            im = Image.open(p)
            im.load()
            w, h = im.size
        except Exception:
            continue
        # Обложка — вертикальная картинка. Ландшафтные сканы, скриншоты
        # просмотрщика и слишком мелкие страницы оставляем со старой обложкой.
        if h < 400 or w < 260 or not (0.5 <= w / h <= 0.95):
            continue
        # Пустая или полностью чёрная страница — не обложка: лучше старая
        # миниатюра, чем чёрный прямоугольник.
        gray = im.convert('L')
        stat = ImageStat.Stat(gray)
        mean, dev = stat.mean[0], stat.stddev[0]
        if dev < 6 or mean < 45 or (mean > 235 and dev < 12):
            continue
        if not looks_like_cover(im):
            continue
        area = w * h
        if best is None or area > best[0]:
            best = (area, im, w, h)
    if best is None:
        print('skip', ident)
        continue
    _, im, w, h = best
    try:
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
    else if (parts[0] === 'skip') {
      skipped.push(parts[1]);
      log(`пропуск ${line.trim().slice(0, 120)}`);
    }
  }
  return { done, skipped };
}

/** Обложки и маркер одним коммитом. Маркер дополняется, а не заменяется:
    повторный прогон по IDS не должен терять уже готовые книги. */
async function uploadBatch(files, marker) {
  // uploadFiles ждёт Blob (не Buffer): иначе HF отвечает
  // «op.content should be a Blob».
  const payload = files.map((file) => ({
    path: `catalog/covers/${path.basename(file)}`,
    content: new Blob([fs.readFileSync(file)], { type: 'image/jpeg' }),
  }));
  const done = [...new Set(marker.done)];
  const doneSet = new Set(done);
  const failed = [...new Set(marker.failed)].filter((id) => !doneSet.has(id));
  payload.push({
    path: 'catalog/page-covers.json',
    content: new Blob([JSON.stringify({ done, failed })], { type: 'application/json' }),
  });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      // Через @huggingface/hub, а не сырой commit: датасет требует Xet для
      // бинарных файлов, и обычный NDJSON-коммит HF отклоняет с 400.
      await uploadFiles({
        repo: { type: 'dataset', name: HF_REPO },
        accessToken: HF_TOKEN,
        files: payload,
        commitTitle: `Обложки со страниц PDF: ${files.length} шт.`,
        branch: 'main',
        useXet: true,
      });
      return;
    } catch (err) {
      const status = Number(err?.statusCode) || 0;
      const message = String(err?.message || err);
      // Ошибка самого запроса (не сеть и не лимит) повтором не лечится.
      const fatal = (status >= 400 && status < 500 && status !== 429) ||
        /Precondition failed|should be a Blob|invalid|Unauthorized/i.test(message);
      if (fatal) throw new Error(`HF ${status || ''}: ${message.slice(0, 400)}`);
      const wait = Math.min(240_000, 10_000 * 2 ** attempt);
      log(
        `HF занят (${status || String(err?.message || err).slice(0, 60)}) — пауза ${Math.round(wait / 1000)} с`,
      );
      await sleep(wait);
    }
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
          // Worker после простоя отвечает медленно: одна попытка часто
          // упирается в таймаут, вторая проходит.
          let file = null;
          for (let attempt = 0; attempt < 2 && !file; attempt += 1) {
            try {
              file = await withTimeout(
                fetchPdfFile(`${WORKER}/catalog/${encodeURIComponent(id)}.pdf`),
                120_000,
                id,
              );
            } catch {
              if (attempt === 1) throw new Error('PDF не открылся');
            }
          }
          if (!file) {
            // Сеть/Worker не отдали файл: не помечаем навсегда, попробуем позже.
            failed += 1;
            log(`${id}: PDF не открылся — оставляю на следующий запуск`);
            continue;
          }
          // На странице бывает несколько XObject: логотип, колонтитул, скан.
          // Сохраняем все подходящие — Pillow выберет самый крупный.
          const refs = await withTimeout(file.pageImageRefs(1), 90_000, id);
          let saved = 0;
          for (const [index, ref] of refs.entries()) {
            try {
              const dataUrl = await withTimeout(file.imageDataUrl(ref), 60_000, id);
              if (!dataUrl) continue;
              fs.writeFileSync(
                path.join(src, `${id}__${index}.img`),
                Buffer.from(dataUrl.replace(/^data:[^,]*,/, ''), 'base64'),
              );
              saved += 1;
            } catch {
              // битый XObject не должен ронять всю книгу
            }
          }
          if (!saved) {
            // Картинки на первой странице нет (шифрование, вектор): старая обложка.
            marker.failed.push(id);
            skipped += 1;
            log(`${id}: на первой странице нет картинки`);
            continue;
          }
          log(`${id}: картинок ${saved}`);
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

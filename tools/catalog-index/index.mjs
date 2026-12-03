/* Массовая разметка книг каталога прямо в приватном датасете.

   Запускается в GitHub Actions матрицей: каждой задаче дают несколько id,
   она скачивает PDF через Worker, достаёт текстовый слой, распознаёт сканы
   tesseract-ом, строит индекс «страница → §/№» и кладёт готовый JSON рядом
   с PDF: catalog/<id>.json. Сайт и бот читают этот JSON через Worker.

   Отличие от tools/textbook-worker: тому нужны части PDF в Telegram и база
   tgcloud, а здесь книги уже лежат в HF — воркеру не нужны ни Telegram, ни
   база. Поэтому разметку можно гнать десятками параллельных задач.

   Секреты: HF_TOKEN. Ключ ИИ нужен только для запасного vision-прохода
   (VISION=1) по страницам, где не сработал OCR. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const HF_REPO = process.env.HF_REPO || 'Boris20128/uchilkin-catalog';
const HF_TOKEN = String(process.env.HF_TOKEN || '').trim();
const CATALOG_BASE = String(process.env.CATALOG_BASE || 'https://catalog.uchilkin.online').replace(/\/+$/, '');
const IDS = String(process.env.IDS || '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);

const MAX_MINUTES = clampInt(process.env.MAX_MINUTES, 320, 5, 350);
const TEXT_MIN_CHARS = clampInt(process.env.TEXT_MIN_CHARS, 20, 5, 200);
/** Длинная сторона страницы в пикселях. -scale-to надёжнее DPI: у сканов
    бывает огромная страница, и рендер в 300 DPI даёт сотни мегапикселей. */
const OCR_MAX_PX = clampInt(process.env.OCR_MAX_PX, 2300, 1000, 3200);
const OCR_JOBS = clampInt(process.env.OCR_JOBS, 3, 1, 8);
const BOOK_MAX_OCR_PAGES = clampInt(process.env.BOOK_MAX_OCR_PAGES, 900, 10, 5000);
const VISION = String(process.env.VISION || '0') === '1';
const MAX_VISION_PAGES = clampInt(process.env.MAX_VISION_PAGES, 12, 0, 200);
const PAGES_PER_BATCH = clampInt(process.env.PAGES_PER_BATCH, 4, 1, 8);
const RENDER_SCALE = clampInt(process.env.RENDER_SCALE, 1100, 700, 2000);
const LLM_BASE = String(process.env.LLM_BASE || 'https://api.reformboss.com/v1').replace(/\/+$/, '');
const LLM_KEY = String(process.env.LLM_API_KEY || '').split(',')[0].trim();
const WORKER_UA = 'uchilkin-catalog-index/1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clampInt(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function log(message) {
  console.log(`[index] ${message}`);
}

/* ------------------------------ источники ------------------------------ */

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/catalog-import/manifest.json'), 'utf8'));
const byId = new Map(manifest.map((book) => [String(book.id), book]));

function hfResolve(repo, filePath) {
  const encoded = String(filePath)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `https://huggingface.co/datasets/${repo}/resolve/main/${encoded}`;
}

async function existsInHf(filePath) {
  try {
    const res = await fetch(hfResolve(HF_REPO, filePath), {
      method: 'HEAD',
      headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function downloadPdf(id, dir) {
  const target = path.join(dir, 'book.pdf');
  const attempts = [
    { url: `${CATALOG_BASE}/catalog/${encodeURIComponent(id)}.pdf`, headers: {} },
    { url: hfResolve(HF_REPO, `catalog/${id}.pdf`), headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {} },
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const res = await fetch(attempt.url, {
        headers: { 'User-Agent': WORKER_UA, ...attempt.headers },
        redirect: 'follow',
        signal: AbortSignal.timeout(15 * 60_000),
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(target));
      const head = Buffer.alloc(4);
      const fd = fs.openSync(target, 'r');
      try {
        fs.readSync(fd, head, 0, 4, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (head.toString() !== '%PDF') throw new Error('ответ не PDF');
      const size = fs.statSync(target).size;
      if (size < 10_000) throw new Error(`PDF слишком маленький (${size} Б)`);
      return target;
    } catch (err) {
      lastError = err;
      log(`${id}: скачать не вышло (${String(err?.message || err).slice(0, 120)})`);
    }
  }
  throw lastError || new Error('PDF не скачался');
}

/* ------------------------------- страницы ------------------------------- */

function pdfPages(pdfPath) {
  try {
    const info = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 60_000 });
    const match = /^Pages:\s+(\d+)/m.exec(info);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

function extractTextPages(pdfPath, total) {
  try {
    const raw = execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', pdfPath, '-'], {
      encoding: 'utf8',
      maxBuffer: 512 * 1024 * 1024,
      timeout: 5 * 60_000,
    });
    const pages = raw.split('\f');
    const out = new Array(total).fill('');
    for (let page = 1; page <= total; page += 1) {
      out[page - 1] = String(pages[page - 1] || '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n');
    }
    return out;
  } catch {
    return new Array(total).fill('');
  }
}

function commandExists(name) {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function ocrPage(pdfPath, page, dir, maxPx) {
  const prefix = path.join(dir, `ocr${page}`);
  try {
    // -scale-to ограничивает длинную сторону: рендер не растёт от размеров страницы.
    await execFileAsync(
      'pdftoppm',
      ['-gray', '-png', '-scale-to', String(maxPx), '-f', String(page), '-l', String(page), '-singlefile', pdfPath, prefix],
      { maxBuffer: 32 * 1024 * 1024, timeout: 120_000 },
    );
  } catch {
    return '';
  }
  const file = `${prefix}.png`;
  if (!fs.existsSync(file)) return '';
  try {
    // Tesseract включает OpenMP и при нескольких процессах начинает тормозить
    // в сотни раз (проверено: 4 страницы = 292 с вместо 2,7 с). Один поток на
    // процесс — и параллельность снова работает.
    const { stdout } = await execFileAsync('tesseract', [file, 'stdout', '-l', 'rus+eng', '--psm', '3'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
      env: { ...process.env, OMP_THREAD_LIMIT: '1' },
    });
    return stdout.replace(/\u0000/g, '').replace(/\r\n?/g, '\n');
  } catch {
    return '';
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* уже удалён */
    }
  }
}

/* -------------------------------- индекс -------------------------------- */

const LABEL_RE = /^[\t ]*(?:§|Тема|Урок|Раздел|Глава|№)[\t ]*[^\r\n]{0,180}/gim;
const TASK_ID = '\\d{1,4}(?:\\.\\d{1,3})?';

function buildIndex(pages, total) {
  const index = [];
  for (let page = 1; page <= total; page += 1) {
    const raw = pages[page - 1] || '';
    // Колонтитул («169 Подобные треугольники») — не задача.
    const content = raw.replace(new RegExp(`^(${page - 1}|${page})\\s+[А-ЯЁA-Z][^\\n]{0,45}\\n`), '');
    const labels = new Set();
    for (const match of content.matchAll(LABEL_RE)) {
      const label = match[0].replace(/\s+/g, ' ').trim();
      if (label.length > 2) labels.add(label.slice(0, 180));
    }
    for (const match of content.matchAll(/^[\t ]*(\d{1,4}(?:\.\d{1,3})?)\.[\t ]+\S/gm)) {
      labels.add(`№ ${match[1]}`);
    }
    for (const match of content.matchAll(/^[\t ]*(\d{1,4})\s+(?=[А-ЯЁA-Z«])/gm)) {
      if (Number(match[1]) <= 1500) labels.add(`№ ${match[1]}`);
    }
    if (labels.size) index.push({ page, label: [...labels].join(' · ') });
  }
  return index;
}

function cleanName(raw) {
  return String(raw)
    .replace(/\s*[·•|].*$/, '')
    .replace(/\b№\s*\d.*$/, '')
    .replace(/(?:\s*\.\s*){2,}.*$/, '')
    .replace(/^[\s.:)–-]+/, '')
    .replace(/\s+\d{1,4}$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function paragraphsFromIndex(index) {
  const byNum = new Map();
  const others = [];
  const seen = new Set();
  const pushOther = (value) => {
    const clean = value.replace(/\s*\d{1,4}\s*$/, '').replace(/\s+/g, ' ').trim();
    if (clean.length > 2 && clean.length <= 60 && !seen.has(clean)) {
      seen.add(clean);
      others.push(clean);
    }
  };
  for (const row of index) {
    for (const match of row.label.matchAll(/§\s*(\d{1,3})(?:[.\-]\d{1,3})?[.:)]?\s*([^§]*)/g)) {
      const number = Number(match[1]);
      const name = cleanName(match[2] ?? '');
      const item = name.length >= 3 ? `§ ${number}. ${name.slice(0, 70)}` : `§ ${number}`;
      const prev = byNum.get(number);
      if (!prev || item.length > prev.length) byNum.set(number, item);
    }
    for (const match of row.label.matchAll(/(?:Глава|Тема|Урок|Раздел)\s+[IVXLC\d]+/gi)) {
      pushOther(match[0]);
    }
  }
  return [
    ...[...byNum.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value),
    ...others.slice(0, 60),
  ];
}

/* ------------------------------ vision ------------------------------ */

const VISION_PROMPT =
  'Ты индексируешь страницы школьного учебника по картинкам. ' +
  'Для КАЖДОЙ страницы верни ровно одну строку в формате ' +
  '«с.N: § X Название · № a–b», где N — номер страницы, написанный на картинке. ' +
  'Указывай параграф/тему, которые начинаются или продолжаются на странице, и номера ' +
  'задач/упражнений, которые на ней напечатаны (подряд идущие номера — диапазоном). ' +
  'Если номеров нет — только параграф. Если страница пустая или без номера — «с.N: —». ' +
  'Только эти строки, без пояснений и markdown.';

function renderPageBase64(pdfPath, page, dir, scale) {
  const prefix = path.join(dir, `p${page}`);
  try {
    execFileSync(
      'pdftoppm',
      ['-jpeg', '-jpegopt', 'quality=66', '-scale-to', String(scale), '-f', String(page), '-l', String(page), '-singlefile', pdfPath, prefix],
      { stdio: 'ignore', timeout: 60_000 },
    );
    const file = `${prefix}.jpg`;
    if (!fs.existsSync(file)) return '';
    const b64 = fs.readFileSync(file).toString('base64');
    fs.unlinkSync(file);
    return b64;
  } catch {
    return '';
  }
}

async function callVision(images) {
  if (!LLM_KEY || !images.length) return '';
  const models = [...new Set(['qwen3.5-omni-plus', 'qwen3.8-omni-flash', 'gpt-4o-mini'].filter(Boolean))];
  const content = [{ type: 'text', text: VISION_PROMPT }];
  for (const image of images) {
    content.push({ type: 'text', text: `страница ${image.page}:` });
    content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.b64}` } });
  }
  for (const model of models) {
    try {
      const res = await fetch(`${LLM_BASE}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${LLM_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content }],
          max_tokens: 2500,
          temperature: 0.1,
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) continue;
      const reply = await res.json();
      const text = reply?.choices?.[0]?.message?.content;
      if (typeof text === 'string' && text.trim()) return text.trim();
    } catch {
      /* следующая модель */
    }
  }
  return '';
}

/** Метки vision: «с.12: § 3 ...» → {12: '§ 3 ...'} */
function parseVisionLabels(text) {
  const map = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*с\.?\s*(\d+)\s*[:.\-]\s*(.*)$/iu.exec(line.trim());
    if (!match) continue;
    const page = Number(match[1]);
    const label = match[2].replace(/\s+/g, ' ').trim();
    if (page > 0 && label && label !== '—' && label !== '-') map.set(page, label.slice(0, 180));
  }
  return map;
}

/* --------------------------------- HF --------------------------------- */

/** Пауза из ответа HF: «about 44 minutes», «about 1 hour» или retry-after. */
function retryDelayMs(res, text, attempt) {
  const header = Number(res.headers.get('retry-after')) || 0;
  if (header > 0) return Math.min(header, 4200) * 1000 + 5000;
  const hours = /in about\s+(\d+)\s+hour/i.exec(text);
  if (hours) return Math.min(Number(hours[1]), 2) * 3_600_000 + 30_000;
  const minutes = /in about\s+(\d+)\s+minute/i.exec(text);
  if (minutes) return Math.min(Number(minutes[1]), 120) * 60_000 + 30_000;
  const seconds = /retry after\s+(\d+)|in about\s+(\d+)\s+second/i.exec(text);
  if (seconds) return (Number(seconds[1] || seconds[2]) + 1) * 1000;
  return res.status === 429 ? 60_000 : 3000 * (attempt + 1);
}

/* Один коммит на пачку книг: HF разрешает 128 коммитов в час на репозиторий,
   поэтому по файлу на книгу 1000+ книг физически не загрузить. */
async function uploadBooks(payloads) {
  if (!payloads.length) return 0;
  const lines = [
    JSON.stringify({
      key: 'header',
      value: { summary: `Разметка ${payloads.length} книг` },
    }),
  ];
  for (const payload of payloads) {
    lines.push(
      JSON.stringify({
        key: 'file',
        value: {
          path: `catalog/${payload.id}.json`,
          encoding: 'base64',
          content: Buffer.from(JSON.stringify(payload)).toString('base64'),
        },
      }),
    );
  }
  const body = `${lines.join('\n')}\n`;
  let lastError = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const res = await fetch(`https://huggingface.co/api/datasets/${HF_REPO}/commit/main`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${HF_TOKEN}`,
          'Content-Type': 'application/x-ndjson',
          'User-Agent': WORKER_UA,
        },
        body,
        signal: AbortSignal.timeout(300_000),
      });
      const text = await res.text();
      if (res.ok) return payloads.length;
      lastError = new Error(`HF ${res.status}: ${text.slice(0, 200)}`);
      if (res.status === 401 || res.status === 403) break;
      const wait = Math.min(retryDelayMs(res, text, attempt), 240_000);
      log(`HF занят (${res.status}) — пауза ${Math.round(wait / 1000)} с, потом повтор`);
      await sleep(wait);
      continue;
    } catch (err) {
      lastError = err;
      await sleep(3000 * (attempt + 1));
    }
  }
  throw lastError || new Error('HF не принял JSON');
}

/* -------------------------------- книга -------------------------------- */

async function indexBook(id) {
  const book = byId.get(id) || { id, title: id };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uchilkin-idx-'));
  try {
    const started = Date.now();
    log(`${id}: скачиваю PDF`);
    const pdfPath = await downloadPdf(id, dir);
    const total = pdfPages(pdfPath);
    if (!total) throw new Error('не удалось определить число страниц');

    const texts = extractTextPages(pdfPath, total);
    const empty = [];
    let textPages = 0;
    for (let page = 1; page <= total; page += 1) {
      if ((texts[page - 1] || '').trim().length >= TEXT_MIN_CHARS) textPages += 1;
      else empty.push(page);
    }
    log(
      `${id}: ${total} стр., текстовый слой ${textPages}, скан ${empty.length}, ` +
        `скачано за ${Math.round((Date.now() - started) / 1000)} с`,
    );

    // Сканы: OCR. Большим книгам чуть уменьшаем страницу, чтобы уложиться в бюджет.
    let scanned = 0;
    if (empty.length && commandExists('tesseract')) {
      const maxPx = total > 450 ? Math.min(OCR_MAX_PX, 1800) : OCR_MAX_PX;
      const todo = empty.slice(0, BOOK_MAX_OCR_PAGES);
      let cursor = 0;
      let done = 0;
      const worker = async () => {
        while (true) {
          const i = cursor++;
          if (i >= todo.length) return;
          const page = todo[i];
          const content = await ocrPage(pdfPath, page, dir, maxPx);
          if (content.trim().length >= TEXT_MIN_CHARS) {
            texts[page - 1] = content;
            scanned += 1;
          }
          done += 1;
          if (done % 25 === 0) log(`${id}: OCR ${done}/${todo.length}`);
        }
      };
      await Promise.all(Array.from({ length: Math.min(OCR_JOBS, todo.length) }, () => worker()));
      log(`${id}: OCR распознал ${scanned}/${todo.length} стр. (${maxPx} px)`);
    }

    // Совсем без текста: запасной vision-проход (по умолчанию выключен).
    let visionPages = 0;
    const stillEmpty = [];
    for (let page = 1; page <= total; page += 1) {
      if ((texts[page - 1] || '').trim().length < TEXT_MIN_CHARS) stillEmpty.push(page);
    }
    const visionLabels = new Map();
    if (VISION && LLM_KEY && stillEmpty.length) {
      const pages = stillEmpty.slice(0, MAX_VISION_PAGES);
      for (let i = 0; i < pages.length; i += PAGES_PER_BATCH) {
        const batch = pages.slice(i, i + PAGES_PER_BATCH);
        const images = [];
        for (const page of batch) {
          const b64 = renderPageBase64(pdfPath, page, dir, RENDER_SCALE);
          if (b64) images.push({ page, b64 });
        }
        if (!images.length) continue;
        const text = await callVision(images);
        const parsed = parseVisionLabels(text);
        for (const [page, label] of parsed) visionLabels.set(page, label);
        visionPages += images.length;
      }
      log(`${id}: vision ${visionPages} стр., меток ${visionLabels.size}`);
    }

    const index = buildIndex(texts, total);
    const merged = new Map(index.map((row) => [row.page, row.label]));
    for (const [page, label] of visionLabels) if (!merged.has(page)) merged.set(page, label);
    const finalIndex = [...merged.entries()].sort((a, b) => a[0] - b[0]).map(([page, label]) => ({ page, label }));
    const paragraphs = paragraphsFromIndex(finalIndex);

    const payload = {
      id,
      book_id: id,
      title: book.title || id,
      subject: book.subject || '',
      grade: book.grade || 0,
      page_count: total,
      pages: texts.map((content, i) => ({ page: i + 1, content })),
      index: finalIndex,
      paragraphs,
      engine: VISION ? 'catalog-index-vision/1' : 'catalog-index/1',
      created_at: new Date().toISOString(),
    };
    const kb = Math.round(Buffer.byteLength(JSON.stringify(payload)) / 1024);
    log(
      `${id}: размечено за ${Math.round((Date.now() - started) / 1000)} с — ${total} стр., ` +
        `текст ${textPages + scanned}, меток ${finalIndex.length}, § ${paragraphs.length}, ${kb} КБ`,
    );
    return payload;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* --------------------------------- main --------------------------------- */

async function main() {
  if (!HF_TOKEN) throw new Error('нет HF_TOKEN');
  if (!IDS.length) throw new Error('не переданы IDS');
  log(`книг в задаче: ${IDS.length}, бюджет ${MAX_MINUTES} мин, OCR ${OCR_JOBS} потоков`);

  const deadline = Date.now() + MAX_MINUTES * 60_000;
  let processed = 0;
  let skipped = 0;
  let failed = 0;
  const pending = [];
  let pendingBytes = 0;

  const flush = async () => {
    if (!pending.length) return;
    const batch = pending.splice(0, pending.length);
    pendingBytes = 0;
    try {
      await uploadBooks(batch);
      processed += batch.length;
      log(`записано книг: ${batch.length}, всего ${processed}`);
    } catch (err) {
      failed += batch.length;
      log(`не удалось записать ${batch.length} книг — ${String(err?.message || err).slice(0, 240)}`);
    }
  };

  for (const id of IDS) {
    if (Date.now() > deadline) {
      log('бюджет времени закончился — остальные книги подберёт следующая волна');
      break;
    }
    try {
      if (await existsInHf(`catalog/${id}.json`)) {
        log(`${id}: разбор уже есть — пропускаю`);
        skipped += 1;
        continue;
      }
      const payload = await indexBook(id);
      pending.push(payload);
      pendingBytes += Buffer.byteLength(JSON.stringify(payload));
      // Один коммит не должен разрастаться до сотен мегабайт: тяжёлые книги
      // отправляем раньше, но всё равно пачкой, а не по файлу.
      if (pendingBytes >= 12 * 1024 * 1024) await flush();
    } catch (err) {
      // Одна книга не должна ронять задачу: остальные в ней всё равно нужны.
      log(`${id}: ошибка — ${String(err?.message || err).slice(0, 240)}`);
    }
  }
  await flush();
  log(`готово книг: ${processed}, уже было: ${skipped}, не записано: ${failed}`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`[index] фатально: ${err?.stack || err}`);
  process.exit(1);
});

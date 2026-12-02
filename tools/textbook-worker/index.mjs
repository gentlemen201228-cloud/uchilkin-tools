/* Облачный воркер разметки учебников.

   Живёт в GitHub Actions, ничего не хранит у себя. Порядок работы:
   1. Спрашивает у tgcloud книги, которым нужен указатель «§/№».
   2. Скачивает части PDF из Telegram через management API (/run → endpoints/jobs).
   3. Склеивает PDF, рендерит страницы в JPEG (poppler).
   4. Отправляет пачки страниц в vision-модель и возвращает текст разметки.
   5. Сохраняет метки и по завершении пишет ученику «Учебник готов».

   Секретов у воркера один: TGCLOUD_TOKEN. Ключи ИИ и прокси он получает из
   самой базы на время запуска (действие config доступно только системному
   пользователю id 0, которым может представиться лишь владелец токена). */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const TGCLOUD_DIR = path.join(ROOT, 'tgcloud');

const CLOUD = process.env.TGCLOUD_URL || 'https://cloud.telegram.org';
const APP_ID = process.env.TGCLOUD_APP || 'app9087379720';
const TOKEN = String(process.env.TGCLOUD_TOKEN || '').trim();

const LLM_BASE = String(process.env.LLM_BASE || 'https://api.reformboss.com/v1').replace(/\/+$/, '');
const PAGES_PER_BATCH = clampInt(process.env.PAGES_PER_BATCH, 4, 2, 12);
const MAX_IMAGES_BYTES = clampInt(process.env.MAX_IMAGES_BYTES, 1_200_000, 400_000, 4_000_000);
const PART_CHUNK = clampInt(process.env.PART_CHUNK, 1_500_000, 200_000, 1_800_000);
const MAX_BOOKS = clampInt(process.env.MAX_BOOKS, 2, 1, 50);
const MAX_MINUTES = clampInt(process.env.MAX_MINUTES, 300, 5, 350);
const RENDER_SCALE = clampInt(process.env.RENDER_SCALE, 1100, 800, 2400);
/** Одна страница в base64: если больше — перерисовываем мельче, чтобы шлюз
    не упёрся в бюджет памяти на тело запроса. */
const PAGE_MAX_B64 = 420_000;
/** Сколько страниц с текстом отправляем в базу за раз. */
const TEXT_BATCH = clampInt(process.env.TEXT_BATCH, 40, 5, 200);
/** Страница с более коротким текстовым слоем считается сканом. */
const TEXT_MIN_CHARS = 20;
/** DPI для OCR: 300 хватает учебнику, 200 — мелкому шрифту уже тяжело. */
const OCR_DPI = clampInt(process.env.OCR_DPI, 300, 150, 600);
/** Параллельные OCR-страницы: у раннера 4 ядра, больше 4 почти не ускоряет. */
const OCR_JOBS = clampInt(process.env.OCR_JOBS, 4, 1, 8);

const SYSTEM_CTX = { initData: { user: { id: 0 } } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clampInt(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function ownerCtx(userId) {
  return { initData: { user: { id: Number(userId) || 0 } } };
}

/* ------------------------------ источники ------------------------------ */

const IMPORT_RE = /(?:from\s*|import\s*\()\s*['"]([^'"]+)['"]/g;

/** Полный набор модулей, нужных endpoints/jobs: /run не смотрит на деплой. */
function buildSources(entry) {
  const sources = new Map();
  const queue = [entry];
  while (queue.length) {
    const moduleName = queue.pop();
    if (sources.has(moduleName)) continue;
    const file = path.join(TGCLOUD_DIR, `${moduleName}.js`);
    if (!fs.existsSync(file)) continue;
    const code = fs.readFileSync(file, 'utf8');
    sources.set(moduleName, code);
    for (const match of code.matchAll(IMPORT_RE)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue; // sdk и sdk/db даёт платформа
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(moduleName), spec));
      queue.push(resolved.replace(/\.js$/, ''));
    }
  }
  return Object.fromEntries(sources);
}

const SOURCES = buildSources('endpoints/jobs');

/* --------------------------- management API --------------------------- */

async function run(args, ctx = SYSTEM_CTX) {
  const res = await fetch(`${CLOUD}/${APP_ID}/manage/run`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'uchilkin-textbook-worker',
    },
    body: JSON.stringify({ module: 'endpoints/jobs', sources: SOURCES, args, ctx }),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`/run ${args?.action}: HTTP ${res.status}, не JSON`);
  }
  if (!res.ok || data?.ok === false) {
    throw new Error(
      `/run ${args?.action}: ${data?.description || `HTTP ${res.status}`}` +
        (data?.parameters?.code ? ` (${data.parameters.code})` : ''),
    );
  }
  // Серверные console.warn (например, «не смог сообщить о готовности»)
  // приходят в log — иначе они теряются и сбой уведомления не видно.
  const serverLog = data.result?.log;
  if (Array.isArray(serverLog)) {
    for (const line of serverLog) log(`[cloud] ${String(line).slice(0, 300)}`);
  }
  return data.result?.result ?? data.result;
}

/* ------------------------------ скачивание ------------------------------ */

function hfResolveUrl(repo, hfPath) {
  const encoded = String(hfPath)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `https://huggingface.co/datasets/${repo}/resolve/main/${encoded}`;
}

/** PDF каталога читаем через Worker: dataset приватный, токена у воркера нет. */
async function downloadFromHf(hfPath, dir, repo) {
  const base = String(process.env.HF_CATALOG_BASE || 'https://catalog.uchilkin.online').replace(/\/+$/, '');
  const pathInRepo = String(hfPath).replace(/^\/+/, '');
  const encoded = pathInRepo
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  const pdfPath = path.join(dir, 'book.pdf');
  let res = await fetch(`${base}/${encoded}`, {
    headers: { 'User-Agent': 'uchilkin-textbook-worker' },
    redirect: 'follow',
  });
  // Если Worker ещё не знает файл, пробуем прямой HF с токеном (если он есть).
  if (!res.ok && process.env.HF_TOKEN) {
    res = await fetch(hfResolveUrl(repo, hfPath), {
      headers: {
        'User-Agent': 'uchilkin-textbook-worker',
        Authorization: `Bearer ${process.env.HF_TOKEN}`,
      },
      redirect: 'follow',
    });
  }
  if (!res.ok) throw new Error(`HF ${res.status} для ${hfPath}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length < 4 || bytes.subarray(0, 4).toString() !== '%PDF') {
    throw new Error('HF отдал не PDF');
  }
  fs.writeFileSync(pdfPath, bytes);
  return pdfPath;
}

async function downloadBook(job, dir) {
  const pdfPath = path.join(dir, 'book.pdf');
  const out = fs.openSync(pdfPath, 'w');
  let written = 0;
  try {
    for (const part of job.parts) {
      let offset = 0;
      while (offset < part.size) {
        const want = Math.min(PART_CHUNK, part.size - offset);
        const chunk = await run(
          {
            action: 'part',
            book_id: job.book_id,
            index: part.index,
            offset,
            length: want,
          },
          ownerCtx(job.user_id),
        );
        const bytes = Buffer.from(chunk.data || '', 'base64');
        if (!bytes.length) throw new Error(`часть ${part.index}: пустой ответ`);
        fs.writeSync(out, bytes, 0, bytes.length);
        written += bytes.length;
        offset += bytes.length;
      }
    }
  } finally {
    fs.closeSync(out);
  }
  if (!written) throw new Error('PDF пустой');
  return pdfPath;
}

function commandExists(name) {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Весь текстовый слой одним проходом: страницы разделены \f. */
function extractTextPages(pdfPath, total) {
  try {
    const raw = execFileSync('pdftotext', ['-layout', '-enc', 'UTF-8', pdfPath, '-'], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    const pages = raw.split('\f');
    const out = new Array(total).fill('');
    for (let page = 1; page <= total; page += 1) {
      out[page - 1] = String(pages[page - 1] || '');
    }
    return out;
  } catch {
    return new Array(total).fill('');
  }
}

/** Скан без текстового слоя: рендерим страницу и читаем tesseract. */
async function ocrPage(pdfPath, page, dir) {
  const prefix = path.join(dir, `ocr${page}`);
  try {
    // Грейскейл вдвое меньше по весу и заметно быстрее для tesseract.
    await execFileAsync(
      'pdftoppm',
      ['-gray', '-png', '-r', String(OCR_DPI), '-f', String(page), '-l', String(page), '-singlefile', pdfPath, prefix],
      { maxBuffer: 16 * 1024 * 1024 },
    );
  } catch {
    return '';
  }
  const file = `${prefix}.png`;
  if (!fs.existsSync(file)) return '';
  try {
    const { stdout } = await execFileAsync('tesseract', [file, 'stdout', '-l', 'rus+eng', '--psm', '3'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return '';
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* файл уже удалён */
    }
  }
}

async function saveTextPages(job, total, pages) {
  if (!pages.length) return { saved: 0 };
  return run(
    { action: 'save-text', book_id: job.book_id, page_count: total, pages },
    ownerCtx(job.user_id),
  );
}

function pdfPages(pdfPath) {
  try {
    const info = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8' });
    const match = /^Pages:\s+(\d+)/m.exec(info);
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

/* ------------------------------- разметка ------------------------------- */

const INDEX_PROMPT =
  'Ты индексируешь страницы школьного учебника по картинкам. ' +
  'Для КАЖДОЙ страницы верни ровно одну строку в формате ' +
  '«с.N: § X Название · № a–b», где N — номер страницы, написанный на картинке. ' +
  'Указывай параграф/тему, которые начинаются или продолжаются на странице, и номера ' +
  'задач/упражнений, которые на ней напечатаны (подряд идущие номера — диапазоном). ' +
  'Если номеров нет — только параграф. Если страница пустая или без номера — «с.N: —». ' +
  'Только эти строки, без пояснений и markdown.';

const STRICT_PROMPT =
  'Верни ТОЛЬКО строки вида «с.N: § X · № a–b», по одной на каждую присланную страницу. ' +
  'Без вступлений, пояснений и markdown. Номер страницы — тот, что написан на картинке.';

function renderPage(pdfPath, page, dir, scale, quality) {
  const prefix = path.join(dir, `p${page}`);
  execFileSync(
    'pdftoppm',
    [
      '-jpeg',
      '-jpegopt',
      `quality=${quality}`,
      '-scale-to',
      String(scale),
      '-f',
      String(page),
      '-l',
      String(page),
      '-singlefile',
      pdfPath,
      prefix,
    ],
    { stdio: 'ignore' },
  );
  const file = `${prefix}.jpg`;
  if (!fs.existsSync(file)) return '';
  const b64 = fs.readFileSync(file).toString('base64');
  fs.unlinkSync(file);
  return b64;
}

function keysOf(config) {
  const fromDb = Array.isArray(config?.keys) ? config.keys : [];
  const fromEnv = String(process.env.LLM_API_KEY || '').split(',');
  return [...new Set([...fromDb, ...fromEnv].map((key) => String(key || '').trim()).filter(Boolean))];
}

function endpointsFor(config) {
  const direct = { url: `${LLM_BASE}/chat/completions`, headers: {}, via: 'direct' };
  const proxy =
    config?.proxy?.url && config?.proxy?.secret
      ? {
          url: `${String(config.proxy.url).replace(/\/+$/, '')}/v1/chat/completions`,
          headers: { 'x-proxy-secret': config.proxy.secret },
          via: 'proxy',
        }
      : null;
  // Обычно прямой запрос к шлюзу короче; прокси — запасной путь со стабильным IP.
  if (String(process.env.LLM_VIA || '').toLowerCase() === 'proxy') {
    return proxy ? [proxy, direct] : [direct];
  }
  return proxy ? [direct, proxy] : [direct];
}

function messageText(reply) {
  const content = reply?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim();
  }
  return '';
}

async function callVision(images, config, prompt = INDEX_PROMPT) {
  if (!images.length) return '';
  const keys = keysOf(config);
  if (!keys.length) throw new Error('нет ключей ИИ');
  const models = [
    ...new Set(
      [
        process.env.LLM_MODEL,
        'qwen3.5-omni-plus',
        'qwen3.8-omni-flash',
        'gpt-4o-mini',
        'sensenova-6.8-flash-lite',
      ]
        .map((model) => String(model || '').trim())
        .filter(Boolean),
    ),
  ];
  const endpoints = endpointsFor(config);
  const content = [{ type: 'text', text: prompt }];
  for (const image of images) {
    content.push({ type: 'text', text: `страница ${image.page}:` });
    content.push({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${image.b64}` },
    });
  }

  let lastError = null;
  let proxyDown = false;
  for (const model of models) {
    let modelBroken = false;
    for (const key of keys.slice(0, 2)) {
      for (const endpoint of endpoints) {
        if (endpoint.via === 'proxy' && proxyDown) continue;
        try {
          const res = await fetch(endpoint.url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${key}`,
              'Content-Type': 'application/json',
              ...endpoint.headers,
            },
            body: JSON.stringify({
              model,
              messages: [{ role: 'user', content }],
              max_tokens: 2500,
              temperature: 0.1,
            }),
            signal: AbortSignal.timeout(90_000),
          });
          if (!res.ok) {
            const body = await res.text();
            const note = `${model} ${endpoint.via}: HTTP ${res.status}`;
            lastError = new Error(`${note} ${body.slice(0, 160)}`);
            log(`vision ${note} ${body.slice(0, 120).replace(/\s+/g, ' ')}`);
            // 401/403 — дело в ключе, пробуем следующий. 429 — ждём и пробуем.
            if (res.status === 401 || res.status === 403) continue;
            if (res.status === 429) {
              await sleep(2500);
              continue;
            }
            // 400/413/5xx — сломана модель или запрос; другие ключи не помогут.
            if (endpoint.via === 'proxy') proxyDown = true;
            modelBroken = true;
            break;
          }
          const reply = await res.json();
          const text = messageText(reply);
          if (text) return text;
          lastError = new Error(`${model} ${endpoint.via}: пустой ответ`);
          modelBroken = true;
          break;
        } catch (err) {
          lastError = err;
          log(`vision ${model} ${endpoint.via}: ${String(err?.message || err).slice(0, 120)}`);
          if (endpoint.via === 'proxy') proxyDown = true;
        }
        await sleep(600);
      }
      if (modelBroken) break;
    }
  }
  throw lastError || new Error('vision не ответил');
}

/* -------------------------------- книга -------------------------------- */

async function saveLabels(job, from, to, text, force, total) {
  return run(
    {
      action: 'save',
      book_id: job.book_id,
      from,
      to,
      text,
      force: Boolean(force),
      page_count: total,
    },
    ownerCtx(job.user_id),
  );
}

/** Подряд идущие страницы: vision нельзя звать на диапазон с дырами —
    он перезапишет пустыми метками уже разобранные страницы. */
function contiguousRuns(pages) {
  const runs = [];
  for (const page of pages) {
    const last = runs[runs.length - 1];
    if (last && page === last[last.length - 1] + 1) last.push(page);
    else runs.push([page]);
  }
  return runs;
}

async function indexBook(job, config, deadline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uchilkin-book-'));
  try {
    let pdfPath;
    if (job.hf_path) {
      if (!config?.hf_repo) throw new Error('в конфиге нет HF-репозитория каталога');
      log(`[${job.title}] скачиваю из Hugging Face: ${job.hf_path}`);
      pdfPath = await downloadFromHf(job.hf_path, dir, config.hf_repo);
    } else {
      const parts = [...job.parts].sort((a, b) => a.index - b.index);
      if (!parts.length) throw new Error('нет частей PDF');
      if (parts.some((part, i) => part.index !== i)) {
        throw new Error('части PDF лежат не по порядку');
      }
      log(`[${job.title}] скачиваю части: ${parts.length}`);
      pdfPath = await downloadBook({ ...job, parts }, dir);
    }

    const total = Math.max(job.page_count || 0, pdfPages(pdfPath));
    if (!total) throw new Error('не удалось определить число страниц');

    const already = await run({ action: 'indexed', book_id: job.book_id }, ownerCtx(job.user_id));
    const donePages = new Set((already?.pages || []).map(Number).filter(Boolean));
    log(`[${job.title}] страниц: ${total}, уже размечено: ${donePages.size}`);

    // 1. Текстовый слой — быстро и бесплатно, без ИИ.
    const texts = extractTextPages(pdfPath, total);
    let textSaved = 0;
    let textBatch = [];
    const flushText = async () => {
      if (!textBatch.length) return;
      const saved = await saveTextPages(job, total, textBatch);
      textSaved += Number(saved?.saved || 0);
      textBatch = [];
    };
    for (let page = 1; page <= total; page += 1) {
      if (donePages.has(page)) continue;
      const content = texts[page - 1] || '';
      if (content.trim().length < TEXT_MIN_CHARS) continue;
      textBatch.push({ page, content });
      if (textBatch.length >= TEXT_BATCH) {
        await flushText();
        if (Date.now() > deadline) {
          log(`[${job.title}] бюджет времени закончился — продолжу в следующий запуск`);
          return false;
        }
      }
    }
    await flushText();
    log(`[${job.title}] текстовый слой: ${textSaved} стр.`);

    // 2. Сканы без текстового слоя — OCR на месте, тоже бесплатно.
    const missing = [];
    for (let page = 1; page <= total; page += 1) {
      if (donePages.has(page)) continue;
      if ((texts[page - 1] || '').trim().length < TEXT_MIN_CHARS) missing.push(page);
    }
    const stillMissing = [];
    if (missing.length && commandExists('tesseract')) {
      log(`[${job.title}] OCR: ${missing.length} стр. (потоков: ${OCR_JOBS})`);
      let ocrBatch = [];
      let saveChain = Promise.resolve();
      let stopped = false;
      let cursor = 0;
      const flush = (force = false) => {
        if (!ocrBatch.length) return saveChain;
        if (!force && ocrBatch.length < 20) return saveChain;
        const batch = ocrBatch;
        ocrBatch = [];
        saveChain = saveChain.then(() => saveTextPages(job, total, batch));
        return saveChain;
      };
      const worker = async () => {
        while (!stopped) {
          if (Date.now() > deadline) {
            stopped = true;
            break;
          }
          const i = cursor++;
          if (i >= missing.length) break;
          const page = missing[i];
          let content = '';
          try {
            content = await ocrPage(pdfPath, page, dir);
          } catch (err) {
            log(`[${job.title}] OCR ${page}: ${String(err?.message || err).slice(0, 100)}`);
          }
          if (content.trim().length >= TEXT_MIN_CHARS) {
            ocrBatch.push({ page, content });
            flush();
          } else {
            stillMissing.push(page);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(OCR_JOBS, missing.length) }, () => worker()),
      );
      await flush(true);
      if (stopped) {
        log(`[${job.title}] бюджет времени закончился на OCR — продолжу в следующий запуск`);
        return false;
      }
    } else {
      stillMissing.push(...missing);
    }
    stillMissing.sort((a, b) => a - b);
    log(`[${job.title}] без текста после OCR: ${stillMissing.length} стр.`);

    // 3. Совсем без текста — vision по картинкам, только как последний путь.
    for (const runPages of contiguousRuns(stillMissing)) {
      let idx = 0;
      while (idx < runPages.length) {
        if (Date.now() > deadline) {
          log(`[${job.title}] бюджет времени закончился на vision — продолжу в следующий запуск`);
          return false;
        }
        const images = [];
        let bytes = 0;
        let covered = idx;
        for (let j = idx; j < runPages.length; j += 1) {
          const page = runPages[j];
          let b64 = '';
          try {
            b64 = renderPage(pdfPath, page, dir, RENDER_SCALE, 68);
            if (b64.length > PAGE_MAX_B64) b64 = renderPage(pdfPath, page, dir, 900, 55);
          } catch {
            /* страницу не отрисовали — метка будет пустой */
          }
          if (!b64) {
            covered = j + 1;
            continue;
          }
          if (images.length && bytes + b64.length > MAX_IMAGES_BYTES) break;
          images.push({ page, b64 });
          bytes += b64.length;
          covered = j + 1;
        }
        if (covered <= idx) covered = idx + 1;
        const from = runPages[idx];
        const to = runPages[Math.min(covered, runPages.length) - 1];

        let text = '';
        if (images.length) text = await callVision(images, config);
        let saved = await saveLabels(job, from, to, text, false, total);
        if (!saved.ok && saved.code === 'LLM_EMPTY' && images.length) {
          const again = await callVision(images, config, STRICT_PROMPT);
          saved = await saveLabels(job, from, to, again, false, total);
        }
        if (!saved.ok && saved.code === 'LLM_EMPTY') {
          // Модель так и не назвала страницы: помечаем их пустыми и идём дальше.
          saved = await saveLabels(job, from, to, '', true, total);
        }
        if (!saved.ok) throw new Error(`save: ${saved.code || 'ошибка'}`);
        log(`[${job.title}] vision ${from}–${to} готово`);
        idx = covered;
        await sleep(300);
      }
    }

    const done = await run(
      { action: 'finish', book_id: job.book_id, page_count: total },
      ownerCtx(job.user_id),
    );
    log(`[${job.title}] готово: ${done.pages} стр., §${done.paragraphs}`);
    return true;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* --------------------------------- main --------------------------------- */

function log(message) {
  console.log(`[worker] ${message}`);
}

async function main() {
  if (!TOKEN) throw new Error('нет TGCLOUD_TOKEN');
  log(`модулей в сборке: ${Object.keys(SOURCES).length}`);

  const config = await run({ action: 'config' });
  log(`ключей ИИ: ${keysOf(config).length}, прокси: ${config?.proxy?.url ? 'да' : 'нет'}`);

  const pending = await run({ action: 'pending' });
  const books = Array.isArray(pending?.books) ? pending.books : [];
  log(`книг в очереди: ${books.length}`);

  const deadline = Date.now() + MAX_MINUTES * 60_000;
  let processed = 0;
  for (const job of books.slice(0, MAX_BOOKS)) {
    if (Date.now() > deadline) break;
    try {
      const done = await indexBook(job, config, deadline);
      if (done) processed += 1;
    } catch (err) {
      // Одну книгу не смогли — остальные всё равно пробуем.
      log(`[${job.title}] ошибка: ${String(err?.message || err).slice(0, 220)}`);
    }
  }
  log(`готово книг: ${processed}`);
}

main().catch((err) => {
  console.error(`[worker] фатально: ${err?.stack || err}`);
  process.exit(1);
});

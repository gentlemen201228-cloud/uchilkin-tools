/* Импорт учебников в каталог «Училкина».

   Для каждой книги из манифеста:
   1. проверяет, нет ли её уже в каталоге (действие catalog-status);
   2. скачивает PDF с so.11klasov.net (нужен Referer — без него 403);
   3. кладёт файл в приватный dataset Hugging Face (`catalog/<id>.pdf`);
   4. регистрирует карточку в tgcloud (действие catalog-add).

   PDF не сохраняется на устройстве владельца: всё идёт потоком из сети в HF.
   Разметку делает отдельный воркер (tools/textbook-worker) — он увидит новые
   книги в очереди `pending` по полю hf_path.

   Запуск:
     node tools/catalog-import/index.mjs --grade 7 --subject Алгебра --limit 5
     node tools/catalog-import/index.mjs --ids so-20719 --dry-run
     node tools/catalog-import/index.mjs --grade 7 --limit 50 --delay 2
     node tools/catalog-import/index.mjs --ids so-20719 --via hf --from telegram
   `--from telegram` берёт книгу из уже загруженных частей Telegram, не трогая
   источник: удобно, когда 11klasov отвечает 403.

   Переменные окружения:
     HF_TOKEN, HF_CATALOG_REPO (по умолчанию Boris20128/uchilkin-catalog),
     TGCLOUD_TOKEN, TGCLOUD_URL, TGCLOUD_APP. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const TGCLOUD_DIR = path.join(ROOT, 'tgcloud');
const MANIFEST = process.env.CATALOG_MANIFEST || path.join(HERE, 'manifest.json');

const CLOUD = process.env.TGCLOUD_URL || 'https://cloud.telegram.org';
const APP_ID = process.env.TGCLOUD_APP || 'app9087379720';
const TOKEN = String(process.env.TGCLOUD_TOKEN || '').trim();
const HF_TOKEN = String(process.env.HF_TOKEN || '').trim();
const HF_REPO = String(process.env.HF_CATALOG_REPO || 'Boris20128/uchilkin-catalog').trim();
const TG_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
const STORAGE_CHAT_ID = String(process.env.TG_STORAGE_CHAT_ID || '').trim();
/** Куда складывать PDF: `hf` — dataset Hugging Face, `telegram` — части в чате бота. */
const VIA = String(process.env.CATALOG_VIA || 'hf').trim();
/** Часть PDF для Telegram: getFile отдаёт боту не больше 20 МБ. */
const PART_BYTES = 10 * 1024 * 1024;
/** Кусок при чтении части через /run: base64 раздувает на треть, лимит ответа ~2,5 МБ. */
const PART_CHUNK = 1_500_000;

const SOURCE_REFERER = 'https://so.11klasov.net/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_PDF_BYTES = 220 * 1024 * 1024;

/* Скачивание через Cloudflare: источник отдаёт ~65 МБ на IP, а адреса
   Cloudflare не упираются в этот лимит так быстро, как адреса GitHub. */
const WORKER_URL = String(process.env.CATALOG_WORKER || 'https://catalog.uchilkin.online')
  .trim()
  .replace(/\/+$/, '');
const PROXY_KEY = String(process.env.CATALOG_PROXY_KEY || '').trim();

function viaWorker(url) {
  return `${WORKER_URL}/dl?u=${encodeURIComponent(url)}&key=${encodeURIComponent(PROXY_KEY)}`;
}

/* -------------------------------- аргументы -------------------------------- */

function parseArgs(argv) {
  const out = {
    grade: 0,
    subject: '',
    limit: 0,
    offset: 0,
    ids: [],
    dryRun: false,
    force: false,
    delay: 1.5,
    via: VIA,
    from: '',
    batch: false,
    catalogOnly: false,
    maxBytes: 36 * 1024 * 1024,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => String(argv[++i] || '');
    if (arg === '--grade') out.grade = Number(next()) || 0;
    else if (arg === '--subject') out.subject = next();
    else if (arg === '--limit') out.limit = Math.max(0, Number(next()) || 0);
    else if (arg === '--offset') out.offset = Math.max(0, Number(next()) || 0);
    else if (arg === '--ids') out.ids = next().split(',').map((id) => id.trim()).filter(Boolean);
    else if (arg === '--delay') out.delay = Math.max(0, Number(next()) || 0);
    else if (arg === '--via') out.via = next();
    else if (arg === '--from') out.from = next().toLowerCase();
    else if (arg === '--max-bytes') out.maxBytes = Math.max(1, Number(next()) || out.maxBytes);
    else if (arg === '--batch') out.batch = true;
    else if (arg === '--catalog-only') out.catalogOnly = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--force') out.force = true;
  }
  return out;
}

/* --------------------------- management API --------------------------- */

const IMPORT_RE = /(?:from\s*|import\s*\()\s*['"]([^'"]+)['"]/g;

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
      if (!spec.startsWith('.')) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(moduleName), spec));
      queue.push(resolved.replace(/\.js$/, ''));
    }
  }
  return Object.fromEntries(sources);
}

const SOURCES = buildSources('endpoints/jobs');
const SYSTEM_CTX = { initData: { user: { id: 0 } } };

async function run(args) {
  // Управляющий API tgcloud ограничивает частоту. Пакетный импорт лезет в него
  // из десятков задач сразу, поэтому 429 здесь — обычное дело, а не сбой.
  for (let attempt = 0; attempt < 14; attempt += 1) {
    let res;
    try {
      res = await fetch(`${CLOUD}/${APP_ID}/manage/run`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          'User-Agent': 'uchilkin-catalog-import',
        },
        body: JSON.stringify({ module: 'endpoints/jobs', sources: SOURCES, args, ctx: SYSTEM_CTX }),
      });
    } catch (err) {
      if (attempt < 13) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw err;
    }

    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      if (attempt < 7) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw new Error(`/run ${args?.action}: HTTP ${res.status}, не JSON`);
    }

    if (!res.ok || data?.ok === false) {
      const message = String(data?.description || `HTTP ${res.status}`);
      const retryAfter = /retry after (\d+)/i.exec(message);
      if (retryAfter && attempt < 13) {
        await sleep((Number(retryAfter[1]) + 1) * 1000);
        continue;
      }
      if (attempt < 13 && (res.status === 429 || res.status >= 500)) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw new Error(
        `/run ${args?.action}: ${message}` +
          (data?.parameters?.code ? ` (${data.parameters.code})` : ''),
      );
    }
    return data.result?.result ?? data.result;
  }
  throw new Error(`/run ${args?.action}: не удалось после повторов`);
}

/* --------------------------------- PDF --------------------------------- */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Скачать PDF во временный файл, не держа книгу в памяти целиком. */
async function downloadPdf(url, dest, from = '') {
  let lastError = null;
  const wrap = (value) => (from === 'worker' ? viaWorker(value) : value);
  let target = wrap(url);
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      const res = await fetch(target, {
        headers: {
          Referer: SOURCE_REFERER,
          'User-Agent': UA,
          Accept: 'application/pdf,application/octet-stream,*/*',
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'same-origin',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const type = String(res.headers.get('content-type') || '').toLowerCase();
      if (type.includes('text/html')) {
        // Иногда в манифесте лежит страница книги, а не файл: ищем прямую ссылку.
        const html = await res.text();
        const found = html.match(/\/download\/\d+\/[^"'\s]+?pdf/i);
        if (found) {
          target = wrap(new URL(found[0].replace(/&amp;/g, '&'), SOURCE_REFERER).href);
          throw new Error('страница книги — повтор по прямой ссылке');
        }
        if (/удалили по просьбе правообладателя/i.test(html)) {
          const gone = new Error('книга удалена у источника');
          gone.gone = true;
          throw gone;
        }
        const htmlError = new Error('источник отдал HTML, а не PDF');
        htmlError.html = true;
        throw htmlError;
      }
      const length = Number(res.headers.get('content-length') || 0);
      if (length && length > MAX_PDF_BYTES) throw new Error(`слишком большой файл: ${length} байт`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const magic = bytes.subarray(0, 8).toString('latin1');
      if (magic.startsWith('AT&T')) {
        // Часть книг на источнике лежит в DJVU: переводим в PDF, иначе сайт не отрисует.
        return await djvuToPdf(bytes, dest);
      }
      if (!magic.startsWith('%PDF')) {
        throw new Error('источник отдал не PDF');
      }
      if (bytes.length > MAX_PDF_BYTES) throw new Error(`слишком большой файл: ${bytes.length} байт`);
      // Источник под нагрузкой обрывает ответ, но отдаёт 200: файл начинается
      // с %PDF и выглядит целым, хотя внутри только первые килобайты. Такой
      // PDF потом не открывается и не размечается, поэтому не сохраняем его.
      if (length && bytes.length < length) {
        throw new Error(`файл скачался не полностью: ${bytes.length} из ${length} байт`);
      }
      if (!bytes.subarray(Math.max(0, bytes.length - 4096)).includes('%%EOF')) {
        throw new Error('файл скачался не полностью: нет конца PDF');
      }
      fs.writeFileSync(dest, bytes);
      return bytes.length;
    } catch (err) {
      lastError = err;
      // 403 — блокировка адреса, а не сбой сети: ждать и долбить бессмысленно,
      // задача должна быстро уйти и уступить место свежей машине.
      // 429 и антибот-заглушка — временные: ждём окно и пробуем снова.
      if (err?.gone) break;
      if (err?.status === 403 && attempt >= 2) break;
      if (attempt < 10) {
        const wait =
          err?.status === 429
            ? 45_000 + Math.random() * 45_000
            : err?.html
              ? 30_000
              : err?.status === 403
                ? 4000
                : 1500 * attempt;
        await sleep(wait);
      }
    }
  }
  throw lastError || new Error('скачивание не удалось');
}

/* DJVU → PDF: на источнике часть учебников выложена в djvu, а сайту нужен PDF. */
async function djvuToPdf(bytes, dest) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const src = `${dest}.djvu`;
  fs.writeFileSync(src, bytes);
  try {
    await exec('ddjvu', ['-format=pdf', '-quality=90', src, dest], {
      timeout: 600_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } finally {
    fs.rmSync(src, { force: true });
  }
  const pdf = fs.readFileSync(dest);
  if (pdf.subarray(0, 4).toString() !== '%PDF') throw new Error('DJVU не преобразовался в PDF');
  return pdf.length;
}

/* -------------------------------- Hugging Face -------------------------------- */
function hfResolveUrl(hfPath) {
  const encoded = String(hfPath)
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `https://huggingface.co/datasets/${HF_REPO}/resolve/main/${encoded}`;
}

async function hfExists(hfPath) {
  try {
    const res = await fetch(hfResolveUrl(hfPath), {
      method: 'HEAD',
      redirect: 'follow',
      headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
    });
    return res.ok;
  } catch {
    return false;
  }
}

/* Один запрос вместо тысячи: какие PDF уже лежат в датасете.
   Повторные запуски благодаря этому пропускают загруженное мгновенно. */
async function listHfCatalog() {
  const have = new Set();
  let url = `https://huggingface.co/api/datasets/${HF_REPO}/tree/main/catalog?recursive=false&limit=1000`;
  try {
    while (url) {
      const res = await fetch(url, { headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {} });
      if (!res.ok) break;
      const page = await res.json();
      if (!Array.isArray(page)) break;
      for (const file of page) {
        if (file.path.endsWith('.pdf')) have.add(file.path.split('/').pop().replace(/\.pdf$/, ''));
      }
      const link = res.headers.get('link') || '';
      const next = /<([^>]+)>;\s*rel="next"/.exec(link);
      url = next ? next[1] : '';
    }
  } catch {
    /* без списка просто проверим каждую книгу по одной */
  }
  return have;
}

async function uploadPdf(hfPath, bytes, contentType = 'application/pdf') {
  // Официальный клиент сам выбирает LFS для больших файлов.
  // Параллельные задачи пишут в один датасет: при конфликте коммита повторяем.
  const { uploadFile } = await import('@huggingface/hub');
  let lastError = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      await uploadFile({
        repo: { name: HF_REPO, type: 'dataset' },
        credentials: { accessToken: HF_TOKEN },
        file: { path: hfPath, content: new Blob([bytes], { type: contentType }) },
      });
      return;
    } catch (err) {
      lastError = err;
      if (attempt < 6) await sleep(2000 * attempt + Math.random() * 1500);
    }
  }
  throw lastError || new Error('загрузка в HF не удалась');
}

/* Несколько PDF одним коммитом: лимит HF — 128 коммитов в час,
   поэтому пачка книг должна уходить вместе, а не по одной. */
async function uploadPdfs(entries) {
  const { commit } = await import('@huggingface/hub');
  let lastError = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      await commit({
        repo: { name: HF_REPO, type: 'dataset' },
        credentials: { accessToken: HF_TOKEN },
        title: `Каталог: ${entries.length} книг`,
        operations: entries.map(({ hfPath, bytes }) => ({
          operation: 'addOrUpdate',
          path: hfPath,
          content: new Blob([bytes], { type: 'application/pdf' }),
        })),
      });
      return;
    } catch (err) {
      lastError = err;
      if (attempt < 6) await sleep(3000 * attempt + Math.random() * 2000);
    }
  }
  throw lastError || new Error('пакетная загрузка в HF не удалась');
}

/* -------------------------------- Telegram -------------------------------- */

/** Собрать PDF из частей, которые уже лежат в Telegram у книги каталога. */
async function downloadFromParts(bookId, parts, dest) {
  const out = fs.openSync(dest, 'w');
  let written = 0;
  try {
    for (const part of parts) {
      let offset = 0;
      while (offset < part.size) {
        const want = Math.min(PART_CHUNK, part.size - offset);
        const chunk = await run({
          action: 'part',
          book_id: bookId,
          index: part.index,
          offset,
          length: want,
        });
        const bytes = Buffer.from(String(chunk?.data || ''), 'base64');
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
  return written;
}

async function sendPdfPart(bytes, filename) {
  const form = new FormData();
  form.append('chat_id', STORAGE_CHAT_ID);
  form.append('disable_notification', 'true');
  form.append('document', new Blob([bytes], { type: 'application/octet-stream' }), filename);
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendDocument`, {
    method: 'POST',
    body: form,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    throw new Error(`Telegram sendDocument: ${data?.description || `HTTP ${res.status}`}`);
  }
  return {
    file_id: data.result?.document?.file_id || '',
    size: Number(data.result?.document?.file_size || bytes.length),
  };
}

/** Режем PDF на части и заливаем в чат бота. Возвращает file_id каждой части. */
async function uploadToTelegram(bookId, bytes, delay) {
  const parts = [];
  for (let offset = 0, index = 0; offset < bytes.length; offset += PART_BYTES, index += 1) {
    if (!STORAGE_CHAT_ID) throw new Error('нет TG_STORAGE_CHAT_ID');
    if (!TG_TOKEN) throw new Error('нет TELEGRAM_BOT_TOKEN');
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + PART_BYTES));
    const sent = await sendPdfPart(chunk, `${bookId}-${index}.part`);
    if (!sent.file_id) throw new Error(`часть ${index}: Telegram не вернул file_id`);
    parts.push({ index, size: chunk.length, file_id: sent.file_id });
    if (delay) await sleep(delay * 1000);
  }
  return parts;
}

/* -------------------------------- карточка -------------------------------- */

function cleanTitle(title) {
  return String(title || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function authorsOf(row) {
  const explicit = String(row.authors || '').trim();
  if (explicit) return explicit.slice(0, 200);
  // В названиях 11klasov автор идёт после « - ».
  const parts = String(row.title || '').split(/\s+-\s+/);
  if (parts.length > 1) return parts[parts.length - 1].replace(/\s+/g, ' ').trim().slice(0, 200);
  return '';
}

/* Сколько коммитов в датасет ушло за последний час. HF разрешает 128,
   поэтому волну лучше не начинать, пока окно не освободилось: иначе
   книги скачаются зря и не смогут загрузиться. */
async function commitsLastHour() {
  try {
    const res = await fetch(`https://huggingface.co/api/datasets/${HF_REPO}/commits/main?limit=200`, {
      headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {},
    });
    if (!res.ok) return null;
    const list = await res.json();
    if (!Array.isArray(list)) return null;
    const hourAgo = Date.now() - 3_600_000;
    return list.filter((item) => new Date(item.date || item.createdAt || 0).getTime() > hourAgo).length;
  } catch {
    return null;
  }
}

/* Пакетный импорт: книги качаются подряд с одного адреса (пока не упрёмся
   в лимит источника ~38 МБ), затем уходят в датасет одним коммитом.
   Так тратится меньше коммитов HF, а волна успевает больше. */
async function runBatch({ list, hfHave, args, tmpDir, budget, startedAt }) {
  const stats = { added: 0, skipped: 0, failed: 0, stoppedByBudget: false };
  if (args.force) throw new Error('--batch не сочетается с --force');
  const maxBytes = Math.max(5 * 1024 * 1024, Number(args.maxBytes) || 36 * 1024 * 1024);
  const maxBooks = args.limit || list.length;
  const picked = [];
  let totalBytes = 0;

  const recent = await commitsLastHour();
  if (recent !== null && recent >= 118) {
    stats.stoppedByBudget = true;
    log(`за час уже ${recent} коммитов HF — волна подождёт, чтобы не упереться в лимит 128`);
    return stats;
  }

  for (const [index, row] of list.entries()) {
    if (budget && (Date.now() - startedAt) / 60_000 >= budget) {
      stats.stoppedByBudget = true;
      log(`бюджет ${budget} мин исчерпан — остальные книги в следующем запуске`);
      break;
    }
    if (picked.length >= maxBooks) break;
    if (hfHave.has(row.id)) {
      stats.skipped += 1;
      continue;
    }
    const prefix = `[${index + 1}/${list.length}] ${row.id}`;
    try {
      const dest = path.join(tmpDir, `${row.id}.pdf`);
      const size = await downloadPdf(row.source, dest, args.from);
      picked.push({ row, dest, size });
      totalBytes += size;
      log(
        `${prefix}: скачано ${(size / 1024 / 1024).toFixed(1)} МБ, ` +
          `в пачке ${(totalBytes / 1024 / 1024).toFixed(1)} МБ`,
      );
    } catch (err) {
      stats.failed += 1;
      log(`${prefix}: ошибка — ${String(err?.message || err).slice(0, 220)}`);
    }
    if (totalBytes >= maxBytes) {
      log(`лимит источника ${(maxBytes / 1024 / 1024).toFixed(0)} МБ — остальное в следующей волне`);
      break;
    }
    if (args.delay) await sleep(args.delay * 1000);
  }

  if (!picked.length) return stats;

  const entries = picked.map(({ row, dest }) => ({
    row,
    hfPath: `catalog/${row.id}.pdf`,
    bytes: fs.readFileSync(dest),
  }));
  try {
    await uploadPdfs(entries);
  } catch (err) {
    const message = String(err?.message || err);
    if (/rate limit for repository commit creation/i.test(message)) {
      stats.stoppedByBudget = true;
      log('лимит коммитов HF исчерпан — волна подождёт следующего окна');
      return stats;
    }
    stats.failed += entries.length;
    log(`пакет: загрузка в HF не удалась — ${message.slice(0, 220)}`);
    return stats;
  }
  for (const { row } of entries) fs.rmSync(path.join(tmpDir, `${row.id}.pdf`), { force: true });
  log(`пакет: загружено в HF ${entries.length} книг`);
  stats.added += entries.length;
  log('карточки в каталоге обновит отдельный проход catalog-sync');
  return stats;
}

/* Карточки каталога по факту загруженных PDF. Регистрация идёт пачками
   через catalog-add-many: управляющий API tgcloud ограничивает частоту,
   а десятки параллельных задач импорта больше его не дёргают. */
async function syncCatalog(args) {
  const all = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const sizes = new Map();
  const indexedIds = new Set();
  let url = `https://huggingface.co/api/datasets/${HF_REPO}/tree/main/catalog?recursive=false&limit=1000`;
  while (url) {
    const res = await fetch(url, { headers: HF_TOKEN ? { Authorization: `Bearer ${HF_TOKEN}` } : {} });
    if (!res.ok) throw new Error(`HF tree: HTTP ${res.status}`);
    const page = await res.json();
    if (!Array.isArray(page)) break;
    for (const file of page) {
      const name = file.path.split('/').pop();
      if (name.endsWith('.json')) {
        indexedIds.add(name.replace(/\.json$/, ''));
        continue;
      }
      if (!name.endsWith('.pdf')) continue;
      sizes.set(name.replace(/\.pdf$/, ''), Number(file.size || file.lfs?.size || 0));
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') || '');
    url = next ? next[1] : '';
  }
  log(`в HF: ${sizes.size}, размечено: ${indexedIds.size}`);

  // Популярные авторские линии: так же, как на сайте, поднимаем их в начало
  // списка. Остальные сортируются по году издания.
  const POPULAR_AUTHORS = [
    'Макарычев', 'Мордкович', 'Алимов', 'Колмогоров', 'Атанасян', 'Мерзляк', 'Виленкин',
    'Никольский', 'Ладыженская', 'Баранов', 'Разумовская', 'Львова', 'Канакина', 'Климанова',
    'Горецкий', 'Коровина', 'Курдюмов', 'Перышкин', 'Мякишев', 'Генденштейн', 'Габриелян',
    'Рудзитис', 'Фельдман', 'Пасечник', 'Каменский', 'Пономарёва', 'Пономарева', 'Босова',
    'Семакин', 'Поляков К.Ю.', 'Боголюбов', 'Данилов', 'Косулина', 'Юдовская', 'Агибалова',
    'Арсентьев', 'Торкунов', 'Алексеев А.И.', 'Баринова', 'Дронов', 'Герасимова', 'Еремин',
    'Быкова', 'Дули', 'Афанасьева', 'Михеева', 'Биболетова', 'Верещагина', 'Комарова',
    'Spotlight', 'Смирнов А.Т.', 'Хренников',
  ];
  const isPopular = (row) => {
    const haystack = `${row.authors || ''} ${row.title || ''}`;
    return POPULAR_AUTHORS.some((author) => haystack.includes(author)) ? 1 : 0;
  };

  const books = all
    .filter((row) => sizes.has(row.id))
    .map((row) => ({
      id: row.id,
      subject: row.subject,
      grade: row.grade,
      title: cleanTitle(row.title),
      author: authorsOf(row),
      publisher: 'so.11klasov.net',
      year: Number(row.year) || null,
      popular: isPopular(row),
      cover_url: row.cover || '',
      source_url: row.source || '',
      hf_path: `catalog/${row.id}.pdf`,
      size: sizes.get(row.id) || 0,
      indexed: indexedIds.has(row.id),
      parts: [],
    }));

  const chunkSize = Math.max(1, Math.min(60, args.limit || 50));
  let created = 0;
  let updated = 0;
  let failed = 0;
  let processed = 0;
  for (let i = 0; i < books.length; i += chunkSize) {
    const chunk = books.slice(i, i + chunkSize);
    try {
      const res = await run({ action: 'catalog-add-many', books: chunk });
      created += Number(res?.created) || 0;
      updated += Number(res?.updated) || 0;
      failed += Array.isArray(res?.failed) ? res.failed.length : 0;
    } catch (err) {
      failed += chunk.length;
      log(`каталог: пачка ${i + 1}—${i + chunk.length}: ${String(err?.message || err).slice(0, 180)}`);
    }
    processed += chunk.length;
    if (processed % 300 === 0 || processed === books.length) {
      log(`каталог: ${processed}/${books.length}, создано ${created}, обновлено ${updated}, ошибок ${failed}`);
    }
    if (args.delay) await sleep(args.delay * 1000);
  }
  log(`итог каталога: создано ${created}, обновлено ${updated}, ошибок ${failed}`);
  return { added: created, skipped: updated, failed, stoppedByBudget: false };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const via = String(args.via || 'hf').toLowerCase();
  if (!['hf', 'telegram'].includes(via)) throw new Error(`неизвестное хранилище: ${via}`);
  if (args.from && !['telegram', 'worker', 'source'].includes(args.from)) {
    throw new Error(`неизвестный источник: ${args.from}`);
  }
  if (args.from === 'worker' && !PROXY_KEY) throw new Error('нет CATALOG_PROXY_KEY');
  if (args.batch && via !== 'hf') throw new Error('--batch имеет смысл только с --via hf');
  if (args.from === 'telegram' && via !== 'hf') {
    throw new Error('--from telegram имеет смысл только вместе с --via hf');
  }
  if (!fs.existsSync(MANIFEST)) throw new Error(`нет манифеста: ${MANIFEST}`);
  if (!TOKEN) throw new Error('нет TGCLOUD_TOKEN');
  if (via === 'hf') {
    if (!HF_TOKEN) throw new Error('нет HF_TOKEN');
    if (!args.dryRun && !HF_REPO) throw new Error('нет HF_CATALOG_REPO');
  } else {
    if (!TG_TOKEN) throw new Error('нет TELEGRAM_BOT_TOKEN');
    if (!STORAGE_CHAT_ID) throw new Error('нет TG_STORAGE_CHAT_ID');
  }

  const all = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const ids = new Set(args.ids);
  let list = all.filter((row) => {
    if (ids.size) return ids.has(row.id);
    if (args.grade && Number(row.grade) !== args.grade) return false;
    if (args.subject && String(row.subject) !== args.subject) return false;
    return true;
  });
  // Срез для пакетного импорта: offset — с какой книги, limit — сколько.
  const start = args.offset || 0;
  list = list.slice(start, start + (args.limit || list.length));

  log(`модулей в сборке: ${Object.keys(SOURCES).length}`);
  log(`хранилище: ${via}`);
  log(`к импорту: ${list.length} из ${all.length}`);

  // Бюджет времени: длинный импорт не должен падать по таймауту Actions.
  // Когда минуты кончились, скрипт выходит штатно, а следующий запуск
  // продолжит с того места: уже добавленные книги пропускаются.
  const budget = Math.max(0, Number(process.env.MAX_MINUTES) || 0);
  const startedAt = Date.now();
  let stoppedByBudget = false;

  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'uchilkin-import-'));
  const hfHave = via === 'hf' && !args.force ? await listHfCatalog() : new Set();
  if (via === 'hf') log(`PDF уже в HF: ${hfHave.size}`);
  let added = 0;
  let skipped = 0;
  let failed = 0;
  try {
    if (args.catalogOnly) {
      const result = await syncCatalog(args);
      added = result.added;
      skipped = result.skipped;
      failed = result.failed;
    } else if (args.batch) {
      const result = await runBatch({ list, hfHave, args, tmpDir, budget, startedAt });
      added = result.added;
      skipped = result.skipped;
      failed = result.failed;
      stoppedByBudget = result.stoppedByBudget;
    } else
    for (const [index, row] of list.entries()) {
      const prefix = `[${index + 1}/${list.length}] ${row.id}`;
      if (budget && (Date.now() - startedAt) / 60_000 >= budget) {
        stoppedByBudget = true;
        log(`бюджет ${budget} мин исчерпан — остальные книги в следующем запуске`);
        break;
      }
      // PDF уже загружен — не дёргаем ни каталог, ни источник.
      if (hfHave.has(row.id) && !args.force) {
        skipped += 1;
        continue;
      }
      try {
        const status = await run({ action: 'catalog-status', catalog_id: row.id });
        if (status?.exists && !args.force) {
          skipped += 1;
          log(`${prefix}: уже в каталоге (${status.index_state || 'без индекса'})`);
          continue;
        }

        const hfPath = via === 'hf' ? `catalog/${row.id}.pdf` : '';
        const dest = path.join(tmpDir, `${row.id}.pdf`);
        let size = 0;
        let parts = [];
        if (args.dryRun) {
          log(`${prefix}: ${row.grade} класс, ${row.subject}, ${cleanTitle(row.title).slice(0, 70)}`);
          continue;
        }

        if (via === 'hf') {
          if (await hfExists(hfPath)) {
            log(`${prefix}: PDF уже в HF`);
          } else if (args.from === 'telegram') {
            const meta = await run({ action: 'catalog-parts', catalog_id: row.id });
            if (!meta?.parts?.length) throw new Error('в Telegram нет частей книги');
            size = await downloadFromParts(meta.book_id, meta.parts, dest);
            log(`${prefix}: собрано из Telegram — ${(size / 1024 / 1024).toFixed(1)} МБ`);
            const bytes = fs.readFileSync(dest);
            await uploadPdf(hfPath, bytes);
            fs.rmSync(dest, { force: true });
            log(`${prefix}: загружено в HF`);
          } else {
            size = await downloadPdf(row.source, dest, args.from);
            log(`${prefix}: скачано ${(size / 1024 / 1024).toFixed(1)} МБ`);
            const bytes = fs.readFileSync(dest);
            await uploadPdf(hfPath, bytes);
            fs.rmSync(dest, { force: true });
            log(`${prefix}: загружено в HF`);
          }
        } else {
          size = await downloadPdf(row.source, dest, args.from);
          log(`${prefix}: скачано ${(size / 1024 / 1024).toFixed(1)} МБ`);
          const bytes = fs.readFileSync(dest);
          parts = await uploadToTelegram(row.id, bytes, args.delay);
          fs.rmSync(dest, { force: true });
          log(`${prefix}: загружено в Telegram — частей ${parts.length}`);
        }

        await run({
          action: 'catalog-add',
          book: {
            id: row.id,
            subject: row.subject,
            grade: row.grade,
            title: cleanTitle(row.title),
            author: authorsOf(row),
            publisher: 'so.11klasov.net',
            cover_url: row.cover || '',
            source_url: row.source || '',
            hf_path: hfPath,
            size,
            parts,
          },
        });
        added += 1;
        log(`${prefix}: добавлено в каталог`);
      } catch (err) {
        failed += 1;
        log(`${prefix}: ошибка — ${String(err?.message || err).slice(0, 220)}`);
      }
      if (args.delay) await sleep(args.delay * 1000);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  log(`итог: добавлено ${added}, пропущено ${skipped}, ошибок ${failed}${stoppedByBudget ? ', пауза по времени' : ''}`);
}

function log(message) {
  console.log(`[import] ${message}`);
}

main().catch((err) => {
  console.error(`[import] фатально: ${err?.stack || err}`);
  process.exit(1);
});

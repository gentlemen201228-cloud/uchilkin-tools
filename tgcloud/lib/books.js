import { api, EndpointError, InputFile, db } from 'sdk';
import { and, asc, desc, eq, inArray, like } from 'sdk/db';
import { books, bookIndex, bookParts, bookPages, classMaterials } from '../schema.js';
import { MAX_BOOK_PART_BYTES, hfCatalogUrl } from './config.js';
import { askLlm } from './llm.js';
import { canReadMaterial, shareMaterial, visibleBooks } from './community.js';
import { dispatchIndexRun } from './worker-dispatch.js';
import { randomId } from './security.js';
import {
  contiguousCursor,
  getIndexText,
  indexedPages,
  labelsForPage,
  labelsFromVision,
  locateInBook,
  mergeParagraphs,
  paragraphsFromIndex,
  saveLabels,
  taskNumbers,
} from './book-index.js';

/* Учебники в Mini App.
   Байты PDF лежат в Telegram (по частям, у каждой — свой file_id), здесь только
   метаданные, текст страниц для поиска и порядок частей. Клиент скачивает части,
   собирает PDF в IndexedDB и рендерит нужные страницы в JPEG — так ИИ видит
   настоящую страницу учебника, а не выжимку из текстового слоя. */

/** Часть учебника. Одна часть должна скачиваться ботом и Mini App целиком
    (у Bot API предел 20 МБ), а через endpoint идёт base64 — он на треть больше.
    Поэтому 12 МБ: запас по обоим ограничениям. */
export const MAX_PART_BYTES = MAX_BOOK_PART_BYTES;
/** Больше четырёх страниц-картинок на вопрос не отправляем: тело запроса к ИИ ~8 МБ. */
export const MAX_PAGE_IMAGES = 4;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i += 1) table[B64.charCodeAt(i)] = i;
  table['-'.charCodeAt(0)] = 62;
  table['_'.charCodeAt(0)] = 63;
  return table;
})();

export function decodeBase64(raw) {
  const text = String(raw || '').replace(/^data:[^,]*,/, '').replace(/[\s=]+/g, '');
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const value = code < 128 ? B64_LOOKUP[code] : -1;
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index] = (buffer >> bits) & 0xff;
      index += 1;
    }
  }
  return out.subarray(0, index);
}

export function encodeBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += B64[(triple >> 18) & 63] + B64[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64[triple & 63] : '=';
  }
  return out;
}

export function bookToApi(row) {
  let paragraphs = [];
  try {
    const parsed = JSON.parse(row.paragraphs || '[]');
    if (Array.isArray(parsed)) paragraphs = parsed.map(String);
  } catch {
    paragraphs = [];
  }
  return {
    id: row.id,
    user_id: String(row.userId),
    subject: row.subject || '',
    name: row.title || 'Учебник',
    title: row.title || 'Учебник',
    author: row.author || '',
    year: row.year ? Number(row.year) : null,
    page_count: Number(row.pageCount || 0),
    text_pages: Number(row.textPages || 0),
    index_state: row.indexState || '',
    index_error: row.indexError || '',
    index_cursor: Number(row.indexCursor || 0),
    paragraphs,
    size: Number(row.size || 0),
    sha256: row.sha256 || '',
    /** PDF каталога лежит в Hugging Face — телефон скачает его по этой ссылке. */
    file_url: hfCatalogUrl(row.storagePath),
    catalog: row.userId === 0,
    created_at: row.createdAt ? new Date(row.createdAt).toISOString() : '',
    updated_at: row.updatedAt ? new Date(row.updatedAt).toISOString() : '',
  };
}

/** Свои учебники и книги класса — одноклассники читают одну и ту же книгу. */
export async function listBooks(userId, subject) {
  const rows = await visibleBooks(userId, subject);
  return rows.map(bookToApi);
}

async function getOwnBook(userId, id) {
  const row = await db.select().from(books).where(eq(books.id, id)).get();
  if (!row || row.userId !== userId) throw new EndpointError('Учебник не найден', { code: 'NOT_FOUND' });
  return row;
}

/** Читать книгу может автор, одноклассник или любой ученик — если это каталог. */
async function getReadableBook(userId, id) {
  const row = await db.select().from(books).where(eq(books.id, id)).get();
  if (!row) throw new EndpointError('Учебник не найден', { code: 'NOT_FOUND' });
  if (row.userId === userId) return row;
  // Системная книга каталога: PDF хранится в HF или частями в Telegram.
  if (row.userId === 0) return row;
  if (await canReadMaterial(userId, 'textbook', row.id)) return row;
  throw new EndpointError('Учебник не найден', { code: 'NOT_FOUND' });
}

/** Старт загрузки: одинаковый файл (SHA-256) второй раз не заливаем. */
export async function prepareBook(userId, body) {
  const title = String(body?.name || 'Учебник').slice(0, 200);
  const subject = String(body?.subject || '').slice(0, 80);
  const sha256 = String(body?.sha256 || '').slice(0, 80);
  const size = Math.max(0, Number(body?.size) || 0);
  const pageCount = Math.max(0, Number(body?.page_count) || 0);

  if (!subject) throw new EndpointError('Сначала выбери предмет', { code: 'NO_SUBJECT' });

  if (sha256) {
    const same = await db
      .select()
      .from(books)
      .where(and(eq(books.userId, userId), eq(books.sha256, sha256)))
      .get();
    if (same) {
      if (same.indexState !== 'ready') {
        const now = new Date();
        await db
          .update(books)
          .set({ indexState: 'uploading', indexError: null, updatedAt: now })
          .where(eq(books.id, same.id))
          .run();
        same.indexState = 'uploading';
        same.indexError = null;
        same.updatedAt = now;
      }
      const parts = await db
        .select()
        .from(bookParts)
        .where(eq(bookParts.bookId, same.id))
        .orderBy(asc(bookParts.part))
        .all();
      // Книга уже была загружена до вступления в класс — теперь она общая.
      await shareMaterial(userId, 'textbook', same.id);
      return {
        book: bookToApi(same),
        existing: true,
        parts: parts.length,
        uploaded_bytes: parts.reduce((sum, part) => sum + Number(part.size || 0), 0),
      };
    }
  }

  const id = randomId('book');
  const now = new Date();
  await db
    .insert(books)
    .values({
      id,
      userId,
      classId: null,
      subject,
      title,
      author: String(body?.author || '').slice(0, 200),
      year: Number(body?.year) || null,
      pageCount,
      sha256,
      size,
      textPages: 0,
      paragraphs: '[]',
      indexState: 'uploading',
      storagePath: '',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const row = await getOwnBook(userId, id);
  await shareMaterial(userId, 'textbook', row.id);
  return { book: bookToApi(row), existing: false, parts: 0 };
}

/** Куда бот кладёт части PDF: своя переписка с учеником (по умолчанию). */
async function storageChat(userId) {
  return String(userId);
}

/* В runtime может не быть таймеров: тогда просто не ждём и отдаём ошибку
   RATE_LIMIT клиенту — он повторит запрос сам. */
const sleep = (ms) =>
  typeof setTimeout === 'function'
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();

/**
 * Кладём часть PDF в переписку с ботом. Флуд-контроль Telegram не должен
 * превращаться в «внутреннюю ошибку»: короткое ожидание переживаем здесь,
 * длинное — возвращаем клиенту кодом RATE_LIMIT, он подождёт и повторит.
 */
async function sendPartDocument(chatId, bytes, bookId, index) {
  const name = `book-${bookId.slice(-8)}-${index}.pdf`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await api.sendDocument({
        chat_id: chatId,
        document: new InputFile(bytes, name, { type: 'application/pdf' }),
        disable_notification: true,
      });
    } catch (err) {
      const description = String(err?.description || err?.message || '');
      const code = Number(err?.code) || 0;
      if (code === 429) {
        const wait = Math.max(1, Number(err?.parameters?.retry_after) || 1);
        if (wait <= 6 && attempt < 2) {
          await sleep(wait * 1000);
          continue;
        }
        throw new EndpointError(
          `Telegram просит подождать ${wait} с перед следующей частью`,
          { code: 'RATE_LIMIT', retry_after: wait },
        );
      }
      if (/chat not found|bot was blocked|user is deactivated|PEER_ID_INVALID/i.test(description)) {
        throw new EndpointError('Открой чат с ботом и нажми /start — после этого учебник загрузится', {
          code: 'BOT_CHAT',
        });
      }
      throw new EndpointError(`Telegram не принял файл: ${description.slice(0, 120)}`, {
        code: 'UPLOAD_FAILED',
      });
    }
  }
  throw new EndpointError('Telegram не принял файл', { code: 'UPLOAD_FAILED' });
}

export async function addPart(userId, bookId, body) {
  const book = await getOwnBook(userId, bookId);
  const index = Math.max(0, Number(body?.index) || 0);
  const bytes = decodeBase64(body?.data);
  if (!bytes.length) throw new EndpointError('Пустая часть файла', { code: 'EMPTY_PART' });
  if (bytes.length > MAX_PART_BYTES) {
    throw new EndpointError('Часть больше 12 МБ — пришли меньший кусок', { code: 'PART_TOO_BIG' });
  }

  const chatId = await storageChat(userId);
  const sent = await sendPartDocument(chatId, bytes, book.id, index);
  const fileId = sent?.document?.file_id;
  if (!fileId) throw new EndpointError('Telegram не принял файл', { code: 'NO_FILE_ID' });

  await db
    .insert(bookParts)
    .values({
      id: `${book.id}_${index}`,
      bookId: book.id,
      part: index,
      fileId,
      size: bytes.length,
      createdAt: new Date(),
    })
    .onConflictDoUpdate({
      target: bookParts.id,
      set: { fileId, size: bytes.length },
    })
    .run();

  await db
    .update(books)
    .set({ indexState: 'uploading', indexError: null, updatedAt: new Date() })
    .where(eq(books.id, book.id))
    .run();

  // Сообщение в переписке не нужно: file_id живёт и после удаления сообщения.
  try {
    await api.deleteMessage({ chat_id: chatId, message_id: sent.message_id });
  } catch {
    /* удалить не смогли — не повод рвать загрузку */
  }

  return { ok: true, index, size: bytes.length, book: bookToApi(book) };
}

/**
 * Часть PDF, у которой уже есть file_id в Telegram.
 * Текстовый бот получает документ сообщением — незачем скачивать его, кодировать
 * в base64 и заливать обратно. Экономим и трафик, и лимит CPU рантайма.
 */
export async function addPartFile(userId, bookId, body) {
  const book = await getOwnBook(userId, bookId);
  const index = Math.max(0, Number(body?.index) || 0);
  const fileId = String(body?.file_id || '').slice(0, 400);
  if (!fileId) throw new EndpointError('Нет file_id', { code: 'NO_FILE_ID' });
  const size = Math.max(0, Number(body?.size) || 0);
  if (size > MAX_PART_BYTES) {
    throw new EndpointError(
      'Учебник больше 12 МБ. Открой Mini App — там файл делится на части, можно до 95 МБ.',
      { code: 'PART_TOO_BIG' },
    );
  }

  await db
    .insert(bookParts)
    .values({
      id: `${book.id}_${index}`,
      bookId: book.id,
      part: index,
      fileId,
      size,
      createdAt: new Date(),
    })
    .onConflictDoUpdate({
      target: bookParts.id,
      set: { fileId, size },
    })
    .run();

  await db
    .update(books)
    .set({ indexState: 'uploading', indexError: null, updatedAt: new Date() })
    .where(eq(books.id, book.id))
    .run();

  return { ok: true, index, size, book: bookToApi(book) };
}

export async function getPart(userId, bookId, body) {
  await getReadableBook(userId, bookId);
  const index = Math.max(0, Number(body?.index) || 0);
  const row = await db
    .select()
    .from(bookParts)
    .where(and(eq(bookParts.bookId, bookId), eq(bookParts.part, index)))
    .get();
  if (!row) throw new EndpointError('Часть не найдена', { code: 'NOT_FOUND' });
  const bytes = await api.getFileContent(row.fileId);
  // Скачивание книги — тоже активность: иначе список решит, что скан завис.
  await db.update(books).set({ updatedAt: new Date() }).where(eq(books.id, bookId)).run();
  return { index, size: bytes.length, data: encodeBase64(bytes) };
}

export async function getPartsMeta(userId, bookId) {
  await getReadableBook(userId, bookId);
  const rows = await db
    .select()
    .from(bookParts)
    .where(eq(bookParts.bookId, bookId))
    .orderBy(asc(bookParts.part))
    .all();
  return { parts: rows.map((r) => ({ index: r.part, size: r.size })) };
}

/** Текстовый слой страниц — только для поиска нужной страницы, в ответ ИИ он не идёт. */
export async function addPages(userId, bookId, body) {
  await getOwnBook(userId, bookId);
  const list = Array.isArray(body?.pages) ? body.pages : [];
  let saved = 0;
  let maxSaved = 0;
  for (const item of list.slice(0, 120)) {
    const page = Math.max(1, Number(item?.page) || 0);
    if (!page) continue;
    const content = String(item?.content || '').slice(0, 8000).trim();
    // Страницы-сканы без текстового слоя не считаем: иначе книга врёт, что разобрана.
    if (!content) continue;
    await db
      .insert(bookPages)
      .values({ id: `${bookId}_${page}`, bookId, page, content })
      .onConflictDoUpdate({ target: bookPages.id, set: { content } })
      .run();
    await saveLabels(bookId, [{ page, label: labelsForPage(content, page) }]);
    saved += 1;
    maxSaved = Math.max(maxSaved, page);
  }
  const total = await db.$count(bookPages, eq(bookPages.bookId, bookId));
  const book = await getOwnBook(userId, bookId);
  await db
    .update(books)
    .set({
      textPages: total,
      // Пустые страницы скана не двигают указатель: их читает ИИ по картинкам.
      indexCursor: Math.max(Number(book.indexCursor || 0), maxSaved),
      updatedAt: new Date(),
    })
    .where(eq(books.id, bookId))
    .run();
  return { saved, text_pages: total };
}

export async function finishBook(userId, bookId, body) {
  const book = await getOwnBook(userId, bookId);
  const pageCount = Math.max(0, Number(body?.page_count) || book.pageCount || 0);
  let list = Array.isArray(body?.paragraphs) ? body.paragraphs.map(String) : [];
  const hasParts = await db.$count(bookParts, eq(bookParts.bookId, book.id));
  const textPages = await db.$count(bookPages, eq(bookPages.bookId, book.id));
  const cursor = Number(book.indexCursor || 0);
  // Текстовый слой покрывает книгу — указатель готов. Скан дочитывает ИИ,
  // до этого книга читается, но честно числится «сканирую».
  const indexReady = cursor >= pageCount || (pageCount > 0 && textPages >= pageCount * 0.6);

  // Клиент мог не найти «§» в текстовом слое — перепроверяем по сохранённым
  // страницам на сервере, чтобы параграфы не терялись из-за парсера.
  if (list.length < 2 && textPages) {
    const rows = await db
      .select({ content: bookPages.content })
      .from(bookPages)
      .where(eq(bookPages.bookId, book.id))
      .all();
    const fromPages = paragraphsFromText(rows.map((row) => row.content).join('\n'));
    if (fromPages.length > list.length) list = fromPages;
  }

  // Указатель страниц знает названия параграфов по всей книге — он важнее
  // короткого списка «§ N» от клиента.
  const fromIndex = await paragraphsFromIndex(book.id);
  const merged = mergeParagraphs(list, fromIndex);
  const paragraphs = merged.length
    ? JSON.stringify(merged.slice(0, 200))
    : book.paragraphs;
  // Без PDF страницы не отрендерить, но текст для поиска уже есть — книгу не теряем.
  const state = hasParts || textPages ? (indexReady ? 'ready' : 'scanning') : 'failed';
  await db
    .update(books)
    .set({ pageCount, paragraphs, indexState: state, indexError: null, textPages, updatedAt: new Date() })
    .where(eq(books.id, book.id))
    .run();
  // Скан без текстового слоя размечает облачный воркер — телефону ждать не нужно.
  if (state === 'scanning' && pageCount > 0) {
    await dispatchIndexRun(book.id).catch(() => false);
  }
  return { book: bookToApi(await getOwnBook(userId, book.id)), has_parts: hasParts, text_pages: textPages };
}

/** Поставить книгу в облачную очередь ещё раз (кнопка ↻ у скана). */
export async function queueBook(userId, bookId) {
  const book = await getOwnBook(userId, bookId);
  const queued = book.indexState !== 'ready' ? await dispatchIndexRun(book.id) : false;
  return { ok: true, queued, book: bookToApi(book) };
}

const TOC_PROMPT =
  'Это страницы оглавления школьного учебника. Перечисли по порядку ВСЕ параграфы: ' +
  'по одному в строке, строго в формате «§ N» (только номер, без названия). ' +
  'Если оглавления на этих страницах нет — верни пустой ответ.';

/** Достаём номера параграфов из ответа модели в любом оформлении. */
function paragraphsFromText(raw, allowPlainNumbers = false) {
  const text = String(raw || '');
  const numbers = [];
  for (const m of text.matchAll(/(?:§|параграф)\s*(\d{1,3})/gi)) numbers.push(Number(m[1]));
  // Модель иногда отвечает просто списком «1. … 2. …» — тоже принимаем.
  // К тексту страниц это не применяем: там любой нумерованный список дал бы мусор.
  if (allowPlainNumbers && !numbers.length) {
    for (const line of text.split(/\n+/)) {
      const m = /^\s*(\d{1,3})(?:[.)]\s|\s*$)/.exec(line);
      if (m) numbers.push(Number(m[1]));
    }
  }
  const out = [];
  for (const n of numbers) {
    if (!n || n > 120) continue;
    const label = `§ ${n}`;
    if (!out.includes(label)) out.push(label);
  }
  return out.sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
}

/**
 * Оглавление по картинкам первых страниц: текстовый слой есть не во всех
 * учебниках, а «§» в оглавлении видно всегда. Как на сайте на Render.
 */
export async function tocBook(userId, bookId, body) {
  const book = await getOwnBook(userId, bookId);
  const images = (Array.isArray(body?.images) ? body.images : [])
    .filter((url) => typeof url === 'string' && url.startsWith('data:image/') && url.length > 200)
    .slice(0, 5);

  let found = [];
  if (images.length) {
    const content = [{ type: 'text', text: TOC_PROMPT }];
    images.forEach((url, i) => {
      content.push({ type: 'text', text: `страница ${i + 2}:` });
      content.push({ type: 'image_url', image_url: { url } });
    });
    try {
      const { text } = await askLlm({
        maxTokens: 600,
        vision: true,
        messages: [{ role: 'user', content }],
      });
      found = paragraphsFromText(text, true);
    } catch (err) {
      console.error('[books] оглавление по ИИ не вышло:', String(err?.message || err).slice(0, 160));
    }
  }

  if (!found.length) {
    // Запасной путь без картинок: текст страниц уже в базе, «§» ищем в нём.
    const rows = await db
      .select({ content: bookPages.content })
      .from(bookPages)
      .where(eq(bookPages.bookId, book.id))
      .all();
    found = paragraphsFromText(rows.map((row) => row.content).join('\n'));
  }

  let existing = [];
  try {
    const parsed = JSON.parse(book.paragraphs || '[]');
    if (Array.isArray(parsed)) existing = parsed.map(String);
  } catch {
    existing = [];
  }
  const merged = mergeParagraphs([...existing, ...found], await paragraphsFromIndex(book.id)).slice(
    0,
    200,
  );
  if (found.length || merged.length > existing.length) {
    await db
      .update(books)
      .set({ paragraphs: JSON.stringify(merged), updatedAt: new Date() })
      .where(eq(books.id, book.id))
      .run();
  }
  return { paragraphs: merged, found: found.length };
}

/**
 * Дозаполнить параграфы у уже готовых книг по сохранённому тексту страниц.
 * Не трогает PDF и ничего не скачивает: если «§» есть в тексте, список
 * появится сразу после обновления, без повторного скана.
 */
export async function reindexParagraphs(userId) {
  const rows = await db.select().from(books).where(eq(books.userId, userId)).all();
  let fixed = 0;
  for (const book of rows) {
    if (book.indexState !== 'ready') continue;
    let existing = [];
    try {
      const parsed = JSON.parse(book.paragraphs || '[]');
      if (Array.isArray(parsed)) existing = parsed;
    } catch {
      existing = [];
    }
    if (existing.length) continue;
    const pages = await db
      .select({ page: bookPages.page, content: bookPages.content })
      .from(bookPages)
      .where(eq(bookPages.bookId, book.id))
      .all();
    for (const page of pages) {
      await saveLabels(book.id, [{ page: page.page, label: labelsForPage(page.content, page.page) }]);
    }
    const list = mergeParagraphs(existing, await paragraphsFromIndex(book.id));
    if (!list.length) continue;
    const maxPage = pages.reduce((max, page) => Math.max(max, page.page), 0);
    await db
      .update(books)
      .set({
        paragraphs: JSON.stringify(list.slice(0, 200)),
        indexCursor: Math.max(Number(book.indexCursor || 0), maxPage),
        updatedAt: new Date(),
      })
      .where(eq(books.id, book.id))
      .run();
    fixed += 1;
  }
  return { fixed };
}

const INDEX_PROMPT =
  'Ты индексируешь страницы школьного учебника по картинкам. ' +
  'Для КАЖДОЙ страницы верни ровно одну строку в формате ' +
  '«с.N: § X Название · № a–b», где N — номер страницы, написанный на картинке. ' +
  'Указывай параграф/тему, которые начинаются или продолжаются на странице, и номера ' +
  'задач/упражнений, которые на ней напечатаны (подряд идущие номера — диапазоном). ' +
  'Если номеров нет — только параграф. Если страница пустая или без номера — «с.N: —». ' +
  'Только эти строки, без пояснений и markdown.';

/**
 * Разметить пачку страниц-сканов: ИИ читает номера параграфов и упражнений.
 * Клиент присылает картинки по порядку, сервер двигает курсор — скан можно
 * прервать и продолжить с той же страницы.
 */
export async function indexVisionChunk(userId, bookId, body) {
  const book = await getOwnBook(userId, bookId);
  const from = Math.max(1, Number(body?.from) || 1);
  const to = Math.min(
    Math.max(from, Number(body?.to) || from),
    Math.max(1, Number(book.pageCount || 0)),
  );
  const images = (Array.isArray(body?.images) ? body.images : [])
    .map((item) => ({
      page: Math.max(1, Number(item?.page) || 0),
      url: String(item?.data_url || ''),
    }))
    .filter(
      (item) =>
        item.page >= from &&
        item.page <= to &&
        /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(item.url) &&
        item.url.length > 200,
    )
    .slice(0, 12);
  if (!images.length) throw new EndpointError('Нет картинок страниц', { code: 'EMPTY_PART' });

  const content = [{ type: 'text', text: INDEX_PROMPT }];
  for (const image of images) {
    content.push({ type: 'text', text: `страница ${image.page}:` });
    content.push({ type: 'image_url', image_url: { url: image.url } });
  }
  const { text, model } = await askLlm({
    vision: true,
    maxTokens: 2500,
    messages: [{ role: 'user', content }],
  });
  const found = await labelsFromVision(text, from, to);
  // Модель должна назвать каждую страницу (пустую — «с.N: —»). Если не назвала
  // ни одной, это сбой ответа: курсор не двигаем, клиент повторит пачку.
  const named = [...found.keys()];
  if (!named.length) throw new EndpointError('ИИ не разобрал страницы', { code: 'LLM_EMPTY' });
  const lastNamed = Math.max(...named);
  const rows = [];
  for (let page = from; page <= lastNamed; page += 1) {
    rows.push({ page, label: found.get(page) ?? '' });
  }
  await saveLabels(book.id, rows);

  const cursor = await contiguousCursor(book.id);
  let existing = [];
  try {
    const parsed = JSON.parse(book.paragraphs || '[]');
    if (Array.isArray(parsed)) existing = parsed.map(String);
  } catch {
    existing = [];
  }
  const merged = mergeParagraphs(existing, await paragraphsFromIndex(book.id));
  await db
    .update(books)
    .set({
      indexCursor: cursor,
      indexState: cursor >= Number(book.pageCount || 0) ? 'ready' : 'scanning',
      indexError: null,
      paragraphs: JSON.stringify(merged.slice(0, 200)),
      updatedAt: new Date(),
    })
    .where(eq(books.id, book.id))
    .run();
  return {
    cursor,
    done: cursor >= Number(book.pageCount || cursor),
    paragraphs: merged.length,
    saved: rows.filter((row) => row.label).length,
    model: model || '',
  };
}

export async function removeBook(userId, bookId) {
  await getOwnBook(userId, bookId);
  const rows = await db.select().from(bookParts).where(eq(bookParts.bookId, bookId)).all();
  for (const row of rows) {
    // Сообщения уже удалены при загрузке — файл уходит из хранилища сам.
    void row;
  }
  await db.delete(bookPages).where(eq(bookPages.bookId, bookId)).run();
  await db.delete(bookIndex).where(eq(bookIndex.bookId, bookId)).run();
  await db.delete(bookParts).where(eq(bookParts.bookId, bookId)).run();
  await db.delete(books).where(eq(books.id, bookId)).run();
  await db
    .delete(classMaterials)
    .where(and(eq(classMaterials.kind, 'textbook'), eq(classMaterials.materialId, bookId)))
    .run();
  return { ok: true };
}

/** Честный статус: загрузка прервалась, книга не готова. */
export async function failBook(userId, bookId, body) {
  const book = await getOwnBook(userId, bookId);
  const reason = String(body?.reason || '').trim().slice(0, 160);
  const hasParts = await db.$count(bookParts, eq(bookParts.bookId, book.id));
  const textPages = await db.$count(bookPages, eq(bookPages.bookId, book.id));
  // Если PDF уже целиком в Telegram, книга читается и без индекса текста.
  if (hasParts && Number(book.pageCount || 0) > 0 && textPages > 0) {
    return { book: bookToApi(book) };
  }
  await db
    .update(books)
    .set({ indexState: 'failed', indexError: reason || 'загрузка прервалась', updatedAt: new Date() })
    .where(eq(books.id, bookId))
    .run();
  return { book: bookToApi(await getOwnBook(userId, bookId)) };
}

/** Перезапуск разбора: текст страниц перезапишет клиент, части PDF уже на месте. */
export async function rescanBook(userId, bookId) {
  const book = await getOwnBook(userId, bookId);
  await db.delete(bookPages).where(eq(bookPages.bookId, book.id)).run();
  await db.delete(bookIndex).where(eq(bookIndex.bookId, book.id)).run();
  await db
    .update(books)
    .set({
      indexState: 'uploading',
      indexError: null,
      textPages: 0,
      indexCursor: 0,
      paragraphs: '[]',
      updatedAt: new Date(),
    })
    .where(eq(books.id, book.id))
    .run();
  return { ok: true, book: bookToApi(await getOwnBook(userId, book.id)) };
}

/* ------------------------------ поиск страниц ------------------------------ */

/** Номера задач и страниц из вопроса — те же правила, что на сайте. */
export { taskNumbers };

function explicitPages(text) {
  const pages = new Set();
  for (const m of String(text || '').matchAll(/(?:стр(?:аниц\w*)?|с\.)\s*(\d{1,3})\b/gi)) {
    const page = Number(m[1]);
    if (page > 0 && page < 1000) pages.add(page);
  }
  return [...pages].slice(0, 2);
}

/** В LIKE-шаблон попадают только цифры и «§» — служебные символы просто убираем. */
function safeNeedle(value) {
  return String(value).replace(/[%_\\]/g, '');
}

async function pagesWith(bookId, needle, limit = 30) {
  return db
    .select({ page: bookPages.page, content: bookPages.content })
    .from(bookPages)
    .where(and(eq(bookPages.bookId, bookId), like(bookPages.content, `%${safeNeedle(needle)}%`)))
    .orderBy(asc(bookPages.page))
    .limit(limit)
    .all();
}

/** Запасной поиск без указателя: номер стоит в начале строки или перед заглавной. */
function pageHasNumber(content, num) {
  const escaped = String(num).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = new RegExp(
    `(?:^|\\n)[\\t ]*(?:№[\\t ]*)?${escaped}[\\t ]*(?:[.)][\\t ]*)?(?=[А-ЯЁA-Z0-9«(])`,
    'm',
  );
  if (start.test(String(content || ''))) return true;
  const inline = new RegExp(`(?:^|[\\s;:])(?:№\\s*)?${escaped}\\s*[.)]?\\s+(?=[А-ЯЁA-Z«(])`);
  return inline.test(String(content || ''));
}

/** locate: по вопросу находит 1–4 страницы учебника. Картинки рендерит телефон. */
export async function locatePages(userId, body) {
  const query = String(body?.query || '');
  const subject = String(body?.subject || '').slice(0, 80);
  const list = (await visibleBooks(userId, subject)).filter((book) =>
    ['ready', 'scanning'].includes(book.indexState),
  );
  if (!list.length) return { pages: [] };

  const numbers = [...taskNumbers(query)];
  const paragraphs = [...query.matchAll(/§\s*(\d{1,3})/g)].map((m) => m[1]);
  const wanted = explicitPages(query);
  const hits = [];
  const seen = new Set();

  const push = (book, page, reason, rank) => {
    const key = `${book.id}:${page}`;
    if (seen.has(key) || !page) return;
    if (book.pageCount && page > book.pageCount) return;
    seen.add(key);
    hits.push({ book_id: book.id, book: book.title, page, reason, rank });
  };

  for (const book of list) {
    for (const page of wanted) push(book, page, `с. ${page}`, 0);
    // Указатель «страница → §/№» — основной путь: он знает все номера упражнений.
    const located = await locateInBook(book.id, query, book.pageCount);
    for (const hit of located) push(book, hit.page, hit.reason, hit.exact ? 1 : 3);

    if (!located.length) {
      for (const num of numbers) {
        const rows = await pagesWith(book.id, num, 30);
        const hit = rows.find((row) => pageHasNumber(row.content, num));
        if (hit) push(book, hit.page, `№ ${num}`, 1);
      }
      for (const num of paragraphs) {
        const rows = await pagesWith(book.id, `§ ${num}`, 10);
        if (rows[0]) push(book, rows[0].page, `§ ${num}`, 2);
      }
    }
  }

  hits.sort((a, b) => a.rank - b.rank || a.page - b.page);
  const picked = [];
  const perBook = new Map();
  for (const hit of hits) {
    const used = perBook.get(hit.book_id) || 0;
    if (used >= MAX_PAGE_IMAGES) continue;
    perBook.set(hit.book_id, used + 1);
    picked.push(hit);
    if (picked.length >= MAX_PAGE_IMAGES) break;
  }
  return { pages: picked.map(({ rank, ...rest }) => rest) };
}

/** Текст указанных страниц — запасной путь, если телефон не смог отрендерить PDF. */
export async function pageTexts(bookId, pages) {
  if (!pages.length) return [];
  const rows = await db
    .select()
    .from(bookPages)
    .where(and(eq(bookPages.bookId, bookId), inArray(bookPages.page, pages)))
    .orderBy(asc(bookPages.page))
    .all();
  return rows
    .filter((row) => String(row.content || '').trim().length > 20)
    .map((row) => ({ page: row.page, content: String(row.content).slice(0, 3500) }));
}

export async function getBookRow(userId, bookId) {
  return getReadableBook(userId, bookId);
}
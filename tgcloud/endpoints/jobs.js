import { api, db, EndpointError } from 'sdk';
import { and, asc, eq, gt, inArray } from 'sdk/db';
import { appConfig, books, bookIndex, bookParts, bookPages } from '../schema.js';
import {
  contiguousCursor,
  labelsForPage,
  labelsFromVision,
  mergeParagraphs,
  paragraphsFromIndex,
  saveLabels,
} from '../lib/book-index.js';
import { addCatalogBook, catalogStatus } from '../lib/catalog.js';
import { getAiProxy, getServiceKeys } from '../lib/service.js';
import { APP_URL, BRAND_URL, HF_CATALOG_REPO } from '../lib/config.js';

/* Фоновые задания для облачного воркера разметки учебников.

   Обычный вызов Mini App платформа всегда помечает ctx.initData.auth_date.
   Внешний воркер ходит через management API `/run`, сам задаёт ctx и может
   представиться системным пользователем (id 0). Такой id не бывает у людей
   в Telegram, поэтому системные действия доступны только тому, у кого есть
   токен приложения. */

const SYSTEM_USER_ID = 0;
const MAX_BATCH = 16;
const PART_CHUNK = 3 * 1024 * 1024;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64(bytes) {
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

function callerId(ctx) {
  return Math.max(0, Number(ctx?.initData?.user?.id) || 0);
}

/** Системный вызов: id 0 и нет auth_date (у настоящего Mini App он всегда есть). */
function isSystem(ctx) {
  return callerId(ctx) === SYSTEM_USER_ID && !ctx?.initData?.auth_date;
}

async function getOwnBook(userId, id) {
  const row = await db.select().from(books).where(eq(books.id, id)).get();
  if (!row || row.userId !== userId) {
    throw new EndpointError('Учебник не найден', { code: 'NOT_FOUND' });
  }
  return row;
}

function parseParagraphs(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/** Заголовок безопасно вставляем в rich-markdown. */
function safeTitle(raw) {
  return String(raw || 'Учебник')
    .replace(/[\\`*_\[\]<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

async function notifyReady(userId, title) {
  const cover = BRAND_URL ? `![](${BRAND_URL}books.png?v=4)\n\n` : '';
  const button = APP_URL
    ? `\n\n<tg-button-row><tg-button type="web_app" url="${APP_URL}">Открыть учебники</tg-button></tg-button-row>`
    : '';
  const markdown =
    `${cover}## 📚 Учебник готов\n\n` +
    `**«${safeTitle(title)}»** разобран: параграфы и номера задач уже в поиске.`;
  try {
    await api.sendRichMessage({
      chat_id: userId,
      rich_message: { markdown: `${markdown}${button}` },
    });
  } catch (err) {
    console.warn('[jobs] не смог сообщить о готовности:', String(err?.message || err).slice(0, 120));
  }
}

async function pendingBooks() {
  const rows = await db
    .select()
    .from(books)
    .where(inArray(books.indexState, ['scanning', 'uploading']))
    .orderBy(asc(books.updatedAt))
    .limit(40)
    .all();
  const now = Date.now();
  const out = [];
  for (const book of rows) {
    const hfPath = String(book.storagePath || '');
    const isCatalog = book.userId === SYSTEM_USER_ID && hfPath.startsWith('catalog/');
    const parts = await db
      .select()
      .from(bookParts)
      .where(eq(bookParts.bookId, book.id))
      .orderBy(asc(bookParts.part))
      .all();
    // У книги каталога части лежат в HF, а не в Telegram — это норма.
    if (!parts.length && !isCatalog) continue;
    // «uploading» могло остаться после закрытого приложения — берём только
    // книги, которые давно не трогали, чтобы не отнимать файл у загрузки.
    if (book.indexState === 'uploading') {
      const touched = book.updatedAt ? new Date(book.updatedAt).getTime() : 0;
      if (now - touched < 10 * 60 * 1000) continue;
    }
    out.push({
      book_id: book.id,
      user_id: book.userId,
      title: book.title || 'Учебник',
      subject: book.subject || '',
      page_count: Number(book.pageCount || 0),
      index_cursor: Number(book.indexCursor || 0),
      index_state: book.indexState || '',
      /** PDF каталога в Hugging Face: воркер скачивает его сам, без Telegram. */
      hf_path: isCatalog ? hfPath : '',
      updated_at: book.updatedAt ? new Date(book.updatedAt).toISOString() : '',
      parts: parts.map((part) => ({
        index: part.part,
        size: Number(part.size || 0),
        file_id: part.fileId,
      })),
    });
  }
  return out;
}

export default async function jobs(input, ctx) {
  const action = String(input?.action || 'pending');
  const system = isSystem(ctx);
  const userId = callerId(ctx);

  if (action === 'config') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    return {
      keys: await getServiceKeys(),
      proxy: await getAiProxy(),
      app_url: APP_URL || '',
      hf_repo: HF_CATALOG_REPO || '',
    };
  }

  if (action === 'config-set') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    const token = String(input?.github_token || '').trim();
    const repo = String(input?.github_repo || '').trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      throw new EndpointError('Нужен репозиторий вида owner/repo', { code: 'BAD_REPO' });
    }
    if (token.length < 20 || token.length > 400) {
      throw new EndpointError('Токен GitHub выглядит некорректно', { code: 'BAD_TOKEN' });
    }
    const value = JSON.stringify({ token, repo });
    await db
      .insert(appConfig)
      .values({ name: 'worker_dispatch', value, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: appConfig.name,
        set: { value, updatedAt: new Date() },
      })
      .run();
    return { ok: true, configured: true, repo };
  }

  if (action === 'config-status') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    const row = await db.select().from(appConfig).where(eq(appConfig.name, 'worker_dispatch')).get();
    let repo = '';
    try {
      repo = JSON.parse(row?.value || '{}').repo || '';
    } catch {
      repo = '';
    }
    return { configured: Boolean(repo), repo };
  }

  if (action === 'catalog-status') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    return catalogStatus({
      id: String(input?.catalog_id || input?.id || ''),
      sourceUrl: String(input?.source_url || ''),
    });
  }

  if (action === 'catalog-parts') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    const status = await catalogStatus({
      id: String(input?.catalog_id || input?.id || ''),
      sourceUrl: String(input?.source_url || ''),
    });
    if (!status?.exists || !status.book_id) {
      throw new EndpointError('Книга не найдена в каталоге', { code: 'NOT_FOUND' });
    }
    const rows = await db
      .select()
      .from(bookParts)
      .where(eq(bookParts.bookId, status.book_id))
      .orderBy(asc(bookParts.part))
      .all();
    return {
      book_id: status.book_id,
      parts: rows.map((part) => ({
        index: Number(part.part || 0),
        size: Number(part.size || 0),
      })),
    };
  }

  /* Выгрузка готового разбора книги: страницы и указатель. Нужна, чтобы сайт
     мог отвечать по сканам без повторного OCR. Читаем страницы порциями по
     номеру (page > after), чтобы не упираться в лимит размера ответа. */
  if (action === 'catalog-export') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    const status = await catalogStatus({ id: String(input?.catalog_id || input?.id || '') });
    if (!status?.exists || !status.book_id) {
      throw new EndpointError('Книга не найдена в каталоге', { code: 'NOT_FOUND' });
    }
    const bookId = status.book_id;
    const after = Math.max(0, Number(input?.after) || 0);
    const limit = Math.min(60, Math.max(1, Number(input?.limit) || 40));
    const rows = await db
      .select({ page: bookPages.page, content: bookPages.content })
      .from(bookPages)
      .where(and(eq(bookPages.bookId, bookId), gt(bookPages.page, after)))
      .orderBy(asc(bookPages.page))
      .limit(limit)
      .all();
    const total = await db.$count(bookPages, eq(bookPages.bookId, bookId));
    const indexRows = after === 0
      ? await db
          .select({ page: bookIndex.page, label: bookIndex.label })
          .from(bookIndex)
          .where(eq(bookIndex.bookId, bookId))
          .orderBy(asc(bookIndex.page))
          .all()
      : [];
    let paragraphs = [];
    if (after === 0) {
      const bookRow = await db.select({ paragraphs: books.paragraphs }).from(books).where(eq(books.id, bookId)).get();
      try {
        const parsed = JSON.parse(bookRow?.paragraphs || '[]');
        if (Array.isArray(parsed)) paragraphs = parsed.map(String);
      } catch {
        paragraphs = [];
      }
    }
    return {
      catalog_id: status.catalog_id,
      book_id: bookId,
      page_count: Number(status.page_count) || 0,
      total,
      after,
      pages: rows.map((row) => ({ page: Number(row.page), content: String(row.content || '') })),
      index: indexRows.map((row) => ({ page: Number(row.page), label: String(row.label || '') })),
      paragraphs,
    };
  }

  if (action === 'catalog-add') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    return addCatalogBook(input?.book || input || {});
  }

  // Регистрация пачкой: управляющий API ограничивает частоту, поэтому 1000 книг
  // по одной через /run упираются в 429. Здесь одна HTTP-запись на десятки книг.
  if (action === 'catalog-add-many') {
    if (!system) throw new EndpointError('Только для воркера', { code: 'FORBIDDEN' });
    const list = Array.isArray(input?.books) ? input.books.slice(0, 60) : [];
    const created = [];
    const updated = [];
    const failed = [];
    for (const book of list) {
      try {
        const res = await addCatalogBook(book || {});
        (res?.created ? created : updated).push(String(book?.id || ''));
      } catch (err) {
        failed.push({
          id: String(book?.id || ''),
          error: String(err?.message || err).slice(0, 200),
        });
      }
    }
    return { created: created.length, updated: updated.length, failed };
  }

  if (action === 'pending') {
    if (system) {
      return { books: await pendingBooks(), system: true };
    }
    // Обычный пользователь видит только свои книги — для отладки из Mini App.
    const all = await pendingBooks();
    return { books: all.filter((book) => book.user_id === userId), system: false };
  }

  if (action === 'part') {
    const book = await getOwnBook(userId, String(input?.book_id || ''));
    const index = Math.max(0, Number(input?.index) || 0);
    const part = await db
      .select()
      .from(bookParts)
      .where(and(eq(bookParts.bookId, book.id), eq(bookParts.part, index)))
      .get();
    if (!part) throw new EndpointError('Часть не найдена', { code: 'NOT_FOUND' });
    const bytes = await api.getFileContent(part.fileId);
    const offset = Math.max(0, Number(input?.offset) || 0);
    const length = Math.min(
      Math.max(1, Number(input?.length) || PART_CHUNK),
      Math.max(0, bytes.length - offset),
    );
    if (!length) throw new EndpointError('Пустой кусок', { code: 'EMPTY_PART' });
    return {
      index,
      size: bytes.length,
      offset,
      length,
      data: encodeBase64(bytes.subarray(offset, offset + length)),
    };
  }

  if (action === 'save') {
    const book = await getOwnBook(userId, String(input?.book_id || ''));
    const from = Math.max(1, Number(input?.from) || 1);
    const to = Math.min(
      Math.max(from, Number(input?.to) || from),
      from + MAX_BATCH - 1,
      Math.max(from, Number(input?.page_count) || Number(book.pageCount) || from),
    );
    const cursorBefore = Number(book.indexCursor || 0);
    if (from > cursorBefore + 1) {
      return { ok: false, code: 'GAP', cursor: cursorBefore };
    }

    const found = await labelsFromVision(String(input?.text || ''), from, to);
    if (!found.size && !input?.force) {
      return { ok: false, code: 'LLM_EMPTY', cursor: cursorBefore };
    }

    const rows = [];
    for (let page = from; page <= to; page += 1) {
      rows.push({ page, label: found.get(page) ?? '' });
    }
    await saveLabels(book.id, rows);

    const cursor = await contiguousCursor(book.id);
    const pageCount = Math.max(
      Number(book.pageCount || 0),
      Number(input?.page_count) || 0,
      to,
    );
    const done = pageCount > 0 && cursor >= pageCount;
    const merged = mergeParagraphs(parseParagraphs(book.paragraphs), await paragraphsFromIndex(book.id));
    await db
      .update(books)
      .set({
        pageCount,
        indexCursor: cursor,
        indexState: done ? 'ready' : 'scanning',
        indexError: null,
        paragraphs: JSON.stringify(merged.slice(0, 200)),
        updatedAt: new Date(),
      })
      .where(eq(books.id, book.id))
      .run();

    return {
      ok: true,
      cursor,
      done,
      saved: rows.filter((row) => row.label).length,
      paragraphs: merged.length,
    };
  }

  /* Какие страницы уже размечены — воркер не переделывает их после обрыва. */
  if (action === 'indexed') {
    const id = String(input?.book_id || '');
    const book = system
      ? await db.select().from(books).where(eq(books.id, id)).get()
      : await getOwnBook(userId, id);
    if (!book) throw new EndpointError('Учебник не найден', { code: 'NOT_FOUND' });
    const rows = await db
      .select({ page: bookIndex.page })
      .from(bookIndex)
      .where(eq(bookIndex.bookId, book.id))
      .all();
    return { pages: rows.map((row) => Number(row.page)).filter(Boolean) };
  }

  /* Быстрый путь: воркер уже вытащил текстовый слой (pdftotext или OCR)
     и присылает страницы пачкой. Метки строим здесь, без ИИ. */
  if (action === 'save-text') {
    const id = String(input?.book_id || '');
    const book = system
      ? await db.select().from(books).where(eq(books.id, id)).get()
      : await getOwnBook(userId, id);
    if (!book) throw new EndpointError('Учебник не найден', { code: 'NOT_FOUND' });

    const list = Array.isArray(input?.pages) ? input.pages : [];
    let saved = 0;
    let maxSaved = 0;
    for (const item of list.slice(0, 400)) {
      const page = Math.max(1, Number(item?.page) || 0);
      if (!page) continue;
      const content = String(item?.content || '').slice(0, 8000).trim();
      if (!content) continue;
      await db
        .insert(bookPages)
        .values({ id: `${book.id}_${page}`, bookId: book.id, page, content })
        .onConflictDoUpdate({ target: bookPages.id, set: { content } })
        .run();
      await saveLabels(book.id, [{ page, label: labelsForPage(content, page) }]);
      saved += 1;
      maxSaved = Math.max(maxSaved, page);
    }

    const textPages = await db.$count(bookPages, eq(bookPages.bookId, book.id));
    const pageCount = Math.max(
      Number(book.pageCount || 0),
      Number(input?.page_count) || 0,
      maxSaved,
    );
    const cursor = Math.max(Number(book.indexCursor || 0), maxSaved);
    await db
      .update(books)
      .set({ textPages, pageCount, indexCursor: cursor, updatedAt: new Date() })
      .where(eq(books.id, book.id))
      .run();
    return { ok: true, saved, text_pages: textPages, cursor, page_count: pageCount };
  }

  if (action === 'finish') {
    const book = await getOwnBook(userId, String(input?.book_id || ''));
    const pageCount = Math.max(
      Number(book.pageCount || 0),
      Number(input?.page_count) || 0,
      await contiguousCursor(book.id),
    );
    if (!pageCount) {
      return { ok: false, code: 'NO_PAGES' };
    }
    const wasReady = book.indexState === 'ready';
    const merged = mergeParagraphs(parseParagraphs(book.paragraphs), await paragraphsFromIndex(book.id));
    await db
      .update(books)
      .set({
        pageCount,
        indexCursor: pageCount,
        indexState: 'ready',
        indexError: null,
        paragraphs: JSON.stringify(merged.slice(0, 200)),
        updatedAt: new Date(),
      })
      .where(eq(books.id, book.id))
      .run();
    if (!wasReady && book.userId !== SYSTEM_USER_ID) await notifyReady(book.userId, book.title);
    return {
      ok: true,
      ready: true,
      pages: pageCount,
      paragraphs: merged.length,
      notified: !wasReady && book.userId !== SYSTEM_USER_ID,
    };
  }

  if (action === 'fail') {
    const book = await getOwnBook(userId, String(input?.book_id || ''));
    await db
      .update(books)
      .set({
        indexState: 'failed',
        indexError: String(input?.reason || 'разметка не удалась').slice(0, 160),
        updatedAt: new Date(),
      })
      .where(eq(books.id, book.id))
      .run();
    return { ok: true };
  }

  throw new EndpointError('Неизвестное действие', { code: 'BAD_ACTION' });
}

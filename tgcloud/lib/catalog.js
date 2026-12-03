import { db, EndpointError } from 'sdk';
import { and, asc, desc, eq, inArray, like, or } from 'sdk/db';
import { books, bookParts, catalogBooks, userCatalog } from '../schema.js';
import { hfCatalogUrl } from './config.js';
import { randomId } from './security.js';

/* Каталог готовых учебников.

   PDF лежит в приватном dataset Hugging Face, наружу его отдаёт Worker
   (catalog.uchilkin.online), в базе — карточка и системная книга
   (books.user_id = 0) с индексом «§/№». Пользователь выбирает книгу,
   и она попадает в visibleBooks: дальше поиск и ответы работают как обычно.

   Импорт наполняет каталог через endpoints/jobs (действия catalog-add и
   catalog-status) — снаружи это доступно только системному пользователю. */

const SUBJECT_ORDER = [
  'Математика',
  'Русский язык',
  'Литература',
  'Алгебра',
  'Геометрия',
  'Информатика',
  'Физика',
  'Химия',
  'Биология',
  'География',
  'История',
  'Обществознание',
  'Английский язык',
  'Немецкий язык',
  'Французский язык',
  'Испанский язык',
  'ОБЗ',
  'Технология',
  'ОДНКНР',
  'ОБЖ',
  'Музыка',
  'Изобразительное искусство',
  'Физическая культура',
];

function subjectRank(subject) {
  const i = SUBJECT_ORDER.indexOf(subject);
  if (i >= 0) return i;
  if (subject === 'Прочее') return 900;
  return 100 + (subject.charCodeAt(0) || 0);
}

function toApi(row, book, selected) {
  return {
    id: row.id,
    book_id: row.bookId,
    subject: row.subject,
    grade: Number(row.grade || 0),
    title: row.title,
    author: row.author || '',
    publisher: row.publisher || '',
    year: row.year ? Number(row.year) : null,
    cover_url: row.coverUrl || '',
    source_url: row.sourceUrl || '',
    hf_path: row.hfPath || '',
    file_url: hfCatalogUrl(row.hfPath),
    popular: Number(row.popular || 0),
    selected: Boolean(selected),
    page_count: book ? Number(book.pageCount || 0) : 0,
    text_pages: book ? Number(book.textPages || 0) : 0,
    index_state: book ? book.indexState || 'uploading' : 'uploading',
    index_error: book?.indexError || '',
    size: book ? Number(book.size || 0) : 0,
  };
}

/** Предметы каталога для класса: [ { subject, count } ]. */
export async function catalogSubjects(grade) {
  const g = Math.max(0, Number(grade) || 0);
  const base = db.select({ subject: catalogBooks.subject }).from(catalogBooks);
  const rows = await (g ? base.where(eq(catalogBooks.grade, g)) : base).all();
  const counts = new Map();
  for (const row of rows) {
    const subject = String(row.subject || '').trim();
    if (!subject) continue;
    counts.set(subject, (counts.get(subject) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([subject, count]) => ({ subject, count }))
    .sort((a, b) => subjectRank(a.subject) - subjectRank(b.subject) || b.count - a.count);
}

/** Список книг: фильтры класс/предмет/поиск, отметка «выбрана». */
export async function listCatalog(userId, { grade = 0, subject = '', q = '', limit = 300 } = {}) {
  const g = Math.max(0, Number(grade) || 0);
  const s = String(subject || '').trim();
  const query = String(q || '').trim();
  const filters = [];
  if (g) filters.push(eq(catalogBooks.grade, g));
  if (s) filters.push(eq(catalogBooks.subject, s));
  if (query) {
    const mask = `%${query.replace(/[%_]/g, ' ')}%`;
    filters.push(or(like(catalogBooks.title, mask), like(catalogBooks.author, mask)));
  }
  const rows = await (filters.length
    ? db
        .select()
        .from(catalogBooks)
        .where(and(...filters))
        .orderBy(desc(catalogBooks.popular), asc(catalogBooks.title))
        .limit(Math.min(500, Math.max(1, Number(limit) || 300)))
    : db
        .select()
        .from(catalogBooks)
        .orderBy(desc(catalogBooks.popular), asc(catalogBooks.title))
        .limit(Math.min(500, Math.max(1, Number(limit) || 300)))
  ).all();
  if (!rows.length) return { books: [] };

  const bookIds = rows.map((row) => row.bookId).filter(Boolean);
  const bookRows = bookIds.length
    ? await db.select().from(books).where(inArray(books.id, bookIds)).all()
    : [];
  const bookById = new Map(bookRows.map((row) => [row.id, row]));

  const picked = await db
    .select({ catalogId: userCatalog.catalogId })
    .from(userCatalog)
    .where(eq(userCatalog.userId, userId))
    .all();
  const selected = new Set(picked.map((row) => row.catalogId));

  return {
    books: rows.map((row) => toApi(row, bookById.get(row.bookId), selected.has(row.id))),
  };
}

/** Выбрать книгу каталога (или снять выбор). */
export async function selectCatalogBook(userId, catalogId, selected) {
  const id = String(catalogId || '').trim();
  if (!id) throw new EndpointError('Не указан учебник', { code: 'NO_BOOK' });
  const row = await db.select().from(catalogBooks).where(eq(catalogBooks.id, id)).get();
  if (!row) throw new EndpointError('Учебник не найден в каталоге', { code: 'NOT_FOUND' });

  const key = `${userId}_${id}`;
  if (selected) {
    await db
      .insert(userCatalog)
      .values({ id: key, userId, catalogId: id })
      .onConflictDoNothing()
      .run();
  } else {
    await db.delete(userCatalog).where(eq(userCatalog.id, key)).run();
  }
  const book = row.bookId
    ? await db.select().from(books).where(eq(books.id, row.bookId)).get()
    : null;
  return { ok: true, selected: Boolean(selected), book: toApi(row, book, Boolean(selected)) };
}

/** Все выбранные пользователем книги — для списков и поиска. */
export async function selectedCatalogBooks(userId) {
  const picked = await db
    .select({ catalogId: userCatalog.catalogId })
    .from(userCatalog)
    .where(eq(userCatalog.userId, userId))
    .all();
  if (!picked.length) return [];
  const rows = await db
    .select()
    .from(catalogBooks)
    .where(
      inArray(
        catalogBooks.id,
        picked.map((row) => row.catalogId),
      ),
    )
    .all();
  return rows;
}

/** Выбранные книги в том же виде, что и список каталога. */
export async function selectedCatalogList(userId) {
  const rows = await selectedCatalogBooks(userId);
  if (!rows.length) return [];
  const bookIds = rows.map((row) => row.bookId).filter(Boolean);
  const bookRows = bookIds.length
    ? await db.select().from(books).where(inArray(books.id, bookIds)).all()
    : [];
  const bookById = new Map(bookRows.map((row) => [row.id, row]));
  return rows.map((row) => toApi(row, bookById.get(row.bookId), true));
}

/** Есть ли книга в каталоге (по id или ссылке источника). */
export async function catalogStatus({ id = '', sourceUrl = '' } = {}) {
  const cleanId = String(id || '').trim();
  const cleanSource = String(sourceUrl || '').trim();
  const row = cleanId
    ? await db.select().from(catalogBooks).where(eq(catalogBooks.id, cleanId)).get()
    : cleanSource
      ? await db.select().from(catalogBooks).where(eq(catalogBooks.sourceUrl, cleanSource)).get()
      : null;
  if (!row) return { exists: false };
  const book = row.bookId
    ? await db.select().from(books).where(eq(books.id, row.bookId)).get()
    : null;
  return {
    exists: true,
    catalog_id: row.id,
    book_id: row.bookId,
    index_state: book?.indexState || '',
    index_cursor: Number(book?.indexCursor || 0),
    page_count: Number(book?.pageCount || 0),
  };
}

/** Регистрация книги каталога (только системный пользователь из импорта). */
export async function addCatalogBook(input) {
  const id = String(input?.id || '')
    .trim()
    .replace(/[^\w.-]/g, '-')
    .slice(0, 80);
  const subject = String(input?.subject || '').trim().slice(0, 80);
  const title = String(input?.title || '').trim().slice(0, 200);
  const hfPath = String(input?.hf_path || '').trim().slice(0, 300);
  const parts = Array.isArray(input?.parts) ? input.parts : [];
  if (!id || !subject || !title || (!hfPath && !parts.length)) {
    throw new EndpointError('Нужны id, subject, title и файл (hf_path или parts)', { code: 'BAD_CATALOG' });
  }
  const grade = Math.max(0, Math.min(11, Number(input?.grade) || 0));
  const author = String(input?.author || '').trim().slice(0, 200);
  const publisher = String(input?.publisher || '').trim().slice(0, 120);
  const year = Number(input?.year) || null;
  const coverUrl = String(input?.cover_url || '').trim().slice(0, 500);
  const sourceUrl = String(input?.source_url || '').trim().slice(0, 500);
  const size = Math.max(0, Number(input?.size) || 0);
  const pageCount = Math.max(0, Number(input?.page_count) || 0);
  // Разметку делает массовый воркер прямо в HF, а не этот сервис. Поэтому
  // синхронизация каталога сообщает, есть ли уже catalog/<id>.json, и карточка
  // сразу считается готовой, а не «размечается» вечно.
  const indexed = Boolean(input?.indexed);

  const existing = await db.select().from(catalogBooks).where(eq(catalogBooks.id, id)).get();
  if (existing) {
    await db
      .update(catalogBooks)
      .set({
        subject,
        grade,
        title,
        author,
        publisher,
        year,
        coverUrl,
        sourceUrl,
        hfPath,
        updatedAt: new Date(),
      })
      .where(eq(catalogBooks.id, id))
      .run();
    if (existing.bookId) {
      const savedParts = await saveBookParts(existing.bookId, parts);
      await db
        .update(books)
        .set({
          subject,
          title,
          author,
          year,
          size,
          storagePath: hfPath,
          ...(indexed ? { indexState: 'ready', indexError: null } : {}),
          ...(savedParts
            ? { pageCount, indexState: 'scanning', indexCursor: 0, textPages: 0, indexError: null }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(books.id, existing.bookId))
        .run();
    }
    return { created: false, catalog_id: id, book_id: existing.bookId, parts: parts.length };
  }

  const bookId = randomId('book');
  const now = new Date();
  await db
    .insert(books)
    .values({
      id: bookId,
      userId: 0,
      subject,
      title,
      author,
      year,
      pageCount,
      size,
      sha256: '',
      textPages: 0,
      paragraphs: '[]',
      indexState: indexed ? 'ready' : 'scanning',
      indexError: null,
      indexCursor: 0,
      storagePath: hfPath,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  await db
    .insert(catalogBooks)
    .values({
      id,
      bookId,
      subject,
      grade,
      title,
      author,
      publisher,
      year,
      coverUrl,
      sourceUrl,
      hfPath,
      popular: Number(input?.popular) || 0,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  await saveBookParts(bookId, parts);
  return { created: true, catalog_id: id, book_id: bookId, parts: parts.length };
}

/** Части PDF в Telegram: системная книга читается тем же путём, что личная. */
async function saveBookParts(bookId, parts) {
  if (!Array.isArray(parts) || !parts.length) return 0;
  await db.delete(bookParts).where(eq(bookParts.bookId, bookId)).run();
  let saved = 0;
  for (const part of parts) {
    const index = Math.max(0, Number(part?.index ?? part?.part) || 0);
    const fileId = String(part?.file_id || part?.fileId || '').trim();
    if (!fileId) continue;
    const size = Math.max(0, Number(part?.size) || 0);
    await db
      .insert(bookParts)
      .values({ id: `${bookId}_${index}`, bookId, part: index, fileId, size })
      .onConflictDoNothing()
      .run();
    saved += 1;
  }
  return saved;
}

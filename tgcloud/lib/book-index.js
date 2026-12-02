import { db } from 'sdk';
import { and, asc, eq } from 'sdk/db';
import { bookIndex } from '../schema.js';

/* Указатель учебника: «страница → §/тема/№ задач».
   Строится из текстового слоя (regex) или по картинкам страниц (ИИ) для сканов.
   По нему ИИ находит страницу с задачей № 485 и видит, к какому параграфу
   относятся номера упражнений. */

const LABEL_RE = /^[\t ]*(?:§|Тема|Урок|Раздел|Глава|№)[\t ]*[^\n]{0,180}/gmi;
const TASK_ID = '\\d{1,4}(?:\\.\\d{1,3})?';
/** Номер страницы учебника из ответа модели: «с.84: …», «84: …». */
const PAGE_LINE_RE = /^[\s*•\-–—]*с?\.?\s*(\d{1,3})\s*[:.)\-–—]\s*(.+)$/i;

/** Единый разбор номера: 6.2 — один идентификатор, не задача 6. */
export function taskNumbers(value) {
  const found = new Set();
  const groups = String(value || '').matchAll(
    new RegExp(`(?:№|упр[а-яё]*\\.?|задач[а-яё]*|задани[ея]|номер)\\s*(${TASK_ID}(?:\\s*[,и–—-]\\s*${TASK_ID})*)`, 'gi'),
  );
  for (const group of groups) {
    const numbers = group[1].match(new RegExp(TASK_ID, 'g')) || [];
    if (numbers.length === 2 && /[–—-]/.test(group[1]) && numbers.every((n) => !n.includes('.'))) {
      const first = Number(numbers[0]);
      const last = Number(numbers[1]);
      if (last >= first && last - first < 1000) {
        for (let n = first; n <= last; n += 1) found.add(String(n));
      }
    } else {
      for (const n of numbers) found.add(n);
    }
  }
  if (new RegExp(`^\\s*${TASK_ID}\\s*$`).test(String(value || '').trim())) {
    found.add(String(value).trim());
  }
  return found;
}

/**
 * Метки одной страницы: параграфы/темы и номера упражнений.
 * Понимает и текст с переносами строк, и старый однострочный слой.
 */
export function labelsForPage(content, page = 1) {
  let text = String(content || '');
  // Колонтитул («169 Подобные треугольники») — не задача и не параграф.
  text = text.replace(new RegExp(`^(${page - 1}|${page})\\s+[А-ЯЁA-Z][^\\n]{0,45}\\n`), '');

  const segments = [];
  let current = null;
  const startSegment = (head) => {
    current = { head: String(head || '').replace(/\s+/g, ' ').trim().slice(0, 180), tasks: [] };
    segments.push(current);
  };
  const addTask = (value) => {
    const n = Number(value);
    if (!n || n > 1500) return;
    if (!current) startSegment('');
    current.tasks.push(String(n));
  };
  const HEAD = /^(?:§\s*\d|Тема\b|Урок\b|Раздел\b|Глава\b)/i;
  const TASK_HEAD = /(?:§|Тема|Урок|Раздел|Глава)\s*$/i;

  if (text.includes('\n')) {
    for (const raw of text.split('\n')) {
      const line = raw.replace(/[\t ]+/g, ' ').trim();
      if (!line) continue;
      if (HEAD.test(line)) {
        startSegment(line);
        continue;
      }
      // Заголовок капсом («ПРИМЕРНАЯ РАБОЧАЯ ПРОГРАММА», «ТЕКСТ»).
      if (/^[А-ЯЁ][А-ЯЁ\s«»,.:()\-–—0-9]{5,80}$/.test(line) && (line.match(/[А-ЯЁ]/g) || []).length >= 4) {
        startSegment(line);
        continue;
      }
      const task =
        /^(\d{1,4}(?:\.\d{1,3})?)[.)]\s+\S/.exec(line) ||
        /^(\d{1,4})\s+(?=[А-ЯЁA-Z«])/.exec(line) ||
        /^№\s*(\d{1,4})\b/.exec(line);
      if (task) addTask(task[1]);
    }
  } else {
    // Старый текстовый слой без переносов: события «заголовок» и «задача»
    // расставляем по позициям и раскладываем задачи по ближайшему §.
    const events = [];
    for (const match of text.matchAll(/§\s*(\d{1,3})[.:)]?\s*([А-ЯЁA-Z][^0-9§]{2,70})/g)) {
      const name = match[2].replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '');
      events.push({ at: match.index, head: name.length >= 3 ? `§ ${match[1]}. ${name}` : `§ ${match[1]}` });
    }
    for (const match of text.matchAll(/(?:^|[.!?]\s+|[\s;:])(\d{1,4})\.[\s]+(?=[А-ЯЁA-Z«(])/g)) {
      const prefix = match[0].slice(0, match[0].indexOf(match[1]));
      const at = match.index + prefix.length;
      if (TASK_HEAD.test(text.slice(Math.max(0, at - 12), at))) continue; // «§ 12.» — номер главы
      events.push({ at, task: match[1] });
    }
    events.sort((a, b) => a.at - b.at);
    for (const event of events) {
      if (event.head) startSegment(event.head);
      else addTask(event.task);
    }
    for (const match of text.matchAll(/(?:^|[.!?]\s+)((?:Тема|Урок|Раздел|Глава)\s+[IVXLC\d]+[^.!?]{0,70})/gi)) {
      const label = match[1].replace(/\s+/g, ' ').trim();
      if (label.length > 3) startSegment(label);
    }
  }

  if (!segments.length) return '';
  return segments
    .map((segment) =>
      [segment.head, segment.tasks.length ? `№ ${compressNumbers(segment.tasks)}` : '']
        .filter(Boolean)
        .join(' · '),
    )
    .filter(Boolean)
    .join(' | ')
    .slice(0, 500);
}

function compressNumbers(values) {
  const sorted = [...new Set(values.map(Number).filter((n) => n > 0))].sort((a, b) => a - b);
  const parts = [];
  let from = null;
  let prev = null;
  for (const n of sorted) {
    if (from === null) {
      from = n;
      prev = n;
      continue;
    }
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    parts.push(from === prev ? String(from) : `${from}–${prev}`);
    from = n;
    prev = n;
  }
  if (from !== null) parts.push(from === prev ? String(from) : `${from}–${prev}`);
  return parts.join(', ');
}

function rowId(bookId, page) {
  return `${bookId}_${page}`;
}

/** Сохранить метки страниц (upsert). Пустая метка тоже значима: страница проверена. */
export async function saveLabels(bookId, entries) {
  for (const entry of entries) {
    const page = Math.max(1, Number(entry?.page) || 0);
    if (!page) continue;
    const label = String(entry?.label || '').slice(0, 400);
    await db
      .insert(bookIndex)
      .values({ id: rowId(bookId, page), bookId, page, label })
      .onConflictDoUpdate({ target: bookIndex.id, set: { label } })
      .run();
  }
}

/** Проиндексировать страницы с текстом и сдвинуть курсор. */
export async function indexTextPages(bookId, pages, cursor) {
  const entries = pages.map((item) => ({
    page: item.page,
    label: labelsForPage(item.content, item.page),
  }));
  await saveLabels(bookId, entries);
  return cursor;
}

/** Докуда указатель заполнен без пропусков: при параллельных пачках это надёжнее. */
export async function contiguousCursor(bookId) {
  const rows = await db
    .select({ page: bookIndex.page })
    .from(bookIndex)
    .where(eq(bookIndex.bookId, bookId))
    .orderBy(asc(bookIndex.page))
    .all();
  let cursor = 0;
  for (const row of rows) {
    if (row.page === cursor + 1) cursor = row.page;
    else if (row.page > cursor + 1) break;
  }
  return cursor;
}

/** Сколько страниц уже просмотрено (для прогресса и продолжения скана). */
export async function indexedPages(bookId) {
  return db.$count(bookIndex, eq(bookIndex.bookId, bookId));
}

const cleanName = (raw) =>
  String(raw || '')
    .replace(/\s*[·•|].*$/, '')
    .replace(/\b№\s*\d.*$/, '')
    .replace(/(?:\s*\.\s*){2,}.*$/, '')
    .replace(/^[\s.:)–-]+/, '')
    .replace(/\s+\d{1,4}$/, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Список параграфов из указателя: «§ N. Название» по возрастанию,
 * затем главы/темы/уроки. Названия берём из меток страниц, а не только из ИИ.
 */
export async function paragraphsFromIndex(bookId) {
  const rows = await db
    .select({ page: bookIndex.page, label: bookIndex.label })
    .from(bookIndex)
    .where(eq(bookIndex.bookId, bookId))
    .orderBy(asc(bookIndex.page))
    .all();
  const byNum = new Map();
  const others = [];
  const seen = new Set();
  const pushOther = (value) => {
    const clean = value.split('·')[0].replace(/\s+/g, ' ').trim();
    if (clean.length > 3 && clean.length <= 60 && !seen.has(clean)) {
      seen.add(clean);
      others.push(clean);
    }
  };
  for (const row of rows) {
    // На странице может начаться один § и продолжиться другой («… | § 13 …»).
    for (const part of String(row.label || '').split('|')) {
      for (const match of part.matchAll(/§\s*(\d{1,3})(?:[.\-]\d{1,3})?[.:)]?\s*([^§]*)/g)) {
        const n = Number(match[1]);
        if (!n || n > 200) continue;
        const name = cleanName(match[2] ?? '');
        const item = name.length >= 3 ? `§ ${n}. ${name.slice(0, 70)}` : `§ ${n}`;
        const prev = byNum.get(n);
        if (!prev || item.length > prev.length) byNum.set(n, item);
      }
      for (const match of part.matchAll(/(?:Глава|Тема|Урок|Раздел)\s+[IVXLC\d]+/gi)) {
        pushOther(match[0]);
      }
    }
  }
  if (!byNum.size && !others.length) {
    // Методички и пособия без «§»: разделы набраны капсом.
    const counts = new Map();
    for (const row of rows) {
      for (const part of String(row.label || '').split('|')) {
        const head = part.split('·')[0].replace(/\s+/g, ' ').trim();
        if (!/^[А-ЯЁ][А-ЯЁ\s«»,.:()\-–—0-9]{5,80}$/.test(head)) continue;
        counts.set(head, (counts.get(head) || 0) + 1);
      }
    }
    for (const [head, count] of counts) {
      if (count <= 3) others.push(head);
    }
  }
  return [
    ...[...byNum.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value),
    ...others.slice(0, 60),
  ];
}

/** Объединить параграфы от клиента/ИИ и из указателя: длинное название важнее. */
export function mergeParagraphs(existing, fromIndex) {
  const byNum = new Map();
  const others = [];
  const seen = new Set();
  const take = (value) => {
    const text = String(value || '').trim();
    if (!text) return;
    const match = /^§\s*(\d{1,3})/.exec(text);
    if (match) {
      const n = Number(match[1]);
      const prev = byNum.get(n);
      if (!prev || text.length > prev.length) byNum.set(n, text.slice(0, 90));
      return;
    }
    const key = text.slice(0, 90);
    if (!seen.has(key) && others.length < 60) {
      seen.add(key);
      others.push(key);
    }
  };
  for (const item of existing || []) take(item);
  for (const item of fromIndex || []) take(item);
  return [
    ...[...byNum.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value),
    ...others,
  ];
}

/** Компактный указатель для промта: «с.84: § 12. Дроби · № 340–355». */
export async function getIndexText(bookId, limit = 400) {
  const rows = await db
    .select({ page: bookIndex.page, label: bookIndex.label })
    .from(bookIndex)
    .where(eq(bookIndex.bookId, bookId))
    .orderBy(asc(bookIndex.page))
    .limit(limit)
    .all();
  return rows
    .filter((row) => String(row.label || '').trim())
    .map((row) => `с.${row.page}: ${row.label}`)
    .join('\n');
}

function expand(pages, pageCount) {
  const out = new Set();
  for (const page of pages) {
    out.add(page);
    out.add(page - 1);
    out.add(page + 1);
  }
  return [...out].filter((page) => page >= 1 && (!pageCount || page <= pageCount)).sort((a, b) => a - b);
}

/** Номера задач из метки страницы: диапазон «340–355» разворачивается. */
export function labelTasks(label) {
  const out = new Set();
  for (const group of String(label || '').matchAll(/№\s*([\d\s,.–—-]+)/g)) {
    for (const token of group[1].split(/[,;]/)) {
      const value = token.trim();
      const range = /^(\d{1,4})\s*[–—-]\s*(\d{1,4})$/.exec(value);
      if (range) {
        const first = Number(range[1]);
        const last = Number(range[2]);
        if (last >= first && last - first < 300) {
          for (let n = first; n <= last; n += 1) out.add(String(n));
        }
        continue;
      }
      const one = /^(\d{1,4}(?:\.\d{1,3})?)$/.exec(value);
      if (one) out.add(one[1]);
    }
  }
  return out;
}

/** Найти страницы по номеру задачи/параграфу внутри одной книги. */
export async function locateInBook(bookId, query, pageCount) {
  const rows = await db
    .select({ page: bookIndex.page, label: bookIndex.label })
    .from(bookIndex)
    .where(eq(bookIndex.bookId, bookId))
    .orderBy(asc(bookIndex.page))
    .all();
  const hits = new Map();
  const note = (page, reason) => {
    const set = hits.get(page) || new Set();
    set.add(reason);
    hits.set(page, set);
  };
  const numbers = taskNumbers(query);
  const tasksByPage = rows.map((row) => ({ page: row.page, tasks: labelTasks(row.label) }));
  for (const num of numbers) {
    for (const row of tasksByPage) {
      if (row.tasks.has(num)) note(row.page, `№ ${num}`);
    }
  }
  for (const match of String(query).matchAll(/§\s*(\d{1,3})/g)) {
    const num = match[1];
    const re = new RegExp(`§\\s*${num}(?!\\d)`);
    for (const row of rows) {
      if (re.test(String(row.label || ''))) note(row.page, `§ ${num}`);
    }
  }
  if (!hits.size) return [];
  // Точные страницы важнее соседних: задача могла продолжиться на следующей,
  // но если номеров несколько, сначала показываем все точные попадания.
  const exact = [...hits.keys()];
  const near = expand(exact, pageCount).filter((page) => !hits.has(page));
  return [
    ...exact
      .sort((a, b) => a - b)
      .map((page) => ({ page, reason: [...hits.get(page)].join(', '), exact: true })),
    ...near.map((page) => ({ page, reason: 'продолжение', exact: false })),
  ];
}

/**
 * Разметить пачку страниц по картинкам (скан без текстового слоя).
 * Возвращает метки, курсор и список страниц, которые модель не назвала.
 */
export async function labelsFromVision(text, from, to) {
  const entries = new Map();
  for (const line of String(text || '').split(/\n+/)) {
    const match = PAGE_LINE_RE.exec(line.trim());
    if (!match) continue;
    const page = Number(match[1]);
    if (page < from || page > to) continue;
    const label = match[2].replace(/\s+/g, ' ').trim().slice(0, 300);
    entries.set(page, label === '—' || label === '-' ? '' : label);
  }
  return entries;
}
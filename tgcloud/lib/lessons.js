import { EndpointError, db } from 'sdk';
import { and, desc, eq } from 'sdk/db';
import { lessons } from '../schema.js';
import { askLlm } from './llm.js';
import { pageTexts } from './books.js';
import { locateInBook } from './book-index.js';
import { visibleBooks, visibleFormats } from './community.js';
import { randomId } from './security.js';

/* Догоняющие уроки: ИИ собирает карточки «выучить → как решать → примеры → практика».
   Ученик проходит их по порядку, ответы на практику проверяет ИИ. */

const str = (value) => (typeof value === 'string' ? value.trim() : '');

function parseStrings(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

const ANSWER_FORMAT_RULES = [
  'Оформление ответа (обязательно):',
  '- Используй markdown: **жирный**, *курсив*, заголовки, списки.',
  '- Таблицы оформляй markdown-таблицами (| столбец | столбец |).',
  '- ЗАПРЕЩЕНО: LaTeX и обозначения $...$, $$...$$. Формулы пиши обычным текстом: -4 < 3x - 10 < 5, x ∈ (2;5), (-9,5; 0,5].',
  '- Дроби с чертой и любые рисунки (числовые прямые, схемы, графики, фигуры) делай инлайн-SVG прямо в тексте ответа: тег <svg>...</svg>.',
  '  Дробь: числитель над горизонтальной чертой, знаменатель под ней (например, <svg width="40" height="52" viewBox="0 0 40 52"><text x="20" y="16" text-anchor="middle" font-size="16" fill="currentColor">1</text><line x1="4" y1="24" x2="36" y2="24" stroke="currentColor" stroke-width="2"/><text x="20" y="44" text-anchor="middle" font-size="16" fill="currentColor">2</text></svg>).',
  '  Геометрические чертежи: точки — <circle r="2.5" fill="currentColor">, отрезки и прямые — <line>, многоугольники — <polygon>, окружности — <circle>, подписи вершин (A, B, C) и данные условия — <text> СЛЕДОМ ОТ элемента, без наложения на линии. Прямые только через <line>/<polyline> — НЕ через path с кривыми.',
  '  Чертёж делай пропорциональным условию: сначала распредели координаты под данные задачи (стороны, углы, середины), всё внутри viewBox с отступом 12–15. Начерти линии, потом точки, потом подписи. Проверь по условию каждую длину и угол — числа на чертеже должны сходиться с условием.',
  '  Цвета SVG: только currentColor (stroke="currentColor" у линий, fill="currentColor" у текста, fill="none" у контуров фигур). stroke="black" и fill="black" ЗАПРЕЩЕНЫ — на тёмной теме рисунок должен быть белым.',
  '  SVG должен быть валидным, с width/height и viewBox, без внешних стилей и скриптов.',
  '- Не оборачивай SVG и таблицы в блоки кода — они должны быть видны в ответе как есть.',
].join('\n');

/** Точное сопоставление привязок: § 1 не совпадает с § 10. */
function formatScore(raw, selected, known) {
  if (!raw?.trim()) return 1;
  const normalize = (value) =>
    value.trim().toLocaleLowerCase('ru').replace(/\s+/g, ' ').replace(/§\s*/g, '§');
  const parts = raw.split('·').map(normalize).filter(Boolean);
  const targets = new Set(selected.map(normalize));
  if (parts.some((part) => targets.has(part))) return 2;
  const labels = new Set([...known].map(normalize));
  return parts.some((part) => labels.has(part) || /§\d/.test(part)) ? 0 : 1;
}

/** Оформление работ для урока: тот же отбор, что и в чатах. */
async function loadFormatText(userId, subject, paragraphs) {
  try {
    const list = await visibleFormats(userId, subject);
    if (!list.length) return null;
    const chips = new Set();
    for (const book of await visibleBooks(userId, subject)) {
      for (const chip of parseStrings(book.paragraphs)) chips.add(chip);
    }
    let best = null;
    let bestScore = 0;
    for (const row of list) {
      const score = formatScore(row.paragraph, paragraphs, chips);
      if (score > bestScore) {
        bestScore = score;
        best = row;
      }
    }
    const text = String(best?.content || '').trim();
    return text || null;
  } catch {
    return null;
  }
}

/** Несколько страниц учебника по выбранным параграфам — опора для урока. */
async function textbookExcerpts(userId, subject, paragraphs) {
  const out = [];
  for (const book of await visibleBooks(userId, subject)) {
    const pages = [];
    for (const query of paragraphs) {
      for (const hit of await locateInBook(book.id, query, book.pageCount)) {
        if (!pages.includes(hit.page)) pages.push(hit.page);
      }
      if (pages.length >= 4) break;
    }
    if (!pages.length) continue;
    const rows = await pageTexts(book.id, pages.slice(0, 4));
    for (const row of rows) {
      if (out.length >= 6) break;
      if (!String(row.content || '').trim()) continue;
      out.push(`Учебник «${book.title}», стр. ${row.page}:\n${String(row.content).slice(0, 6000)}`);
    }
    if (out.length >= 6) break;
  }
  return out;
}

function normalizeCard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = str(raw.type);
  if (type === 'practice') {
    const question = str(raw.question) || str(raw.content);
    if (!question) return null;
    return {
      type: 'practice',
      title: str(raw.title) || 'Практика',
      question,
      answer: str(raw.answer),
      solution: str(raw.solution),
    };
  }
  if (type === 'learn' || type === 'method' || type === 'example') {
    const content = str(raw.content) || str(raw.question);
    if (!content) return null;
    return { type, title: str(raw.title), content };
  }
  return null;
}

/** Достаёт {title, cards} из ответа модели; при обрыве — собирает целые карточки. */
export function parseLessonJson(raw) {
  const cleaned = String(raw || '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  let data = null;
  if (match) {
    try {
      data = JSON.parse(match[0]);
    } catch {
      data = null;
    }
  }
  const cards = [];
  let title = '';
  if (data) {
    title = str(data.title);
    for (const item of Array.isArray(data.cards) ? data.cards : []) {
      const card = normalizeCard(item);
      if (card) cards.push(card);
    }
  } else {
    // Обрезанный ответ: вытаскиваем целые объекты карточек по одному.
    for (const part of cleaned.split(/(?<=\})\s*,/)) {
      try {
        const obj = JSON.parse(part.replace(/^[\s\[]+|[\s\]]+$/g, '').replace(/,\s*$/, ''));
        const card = normalizeCard(obj);
        if (card) cards.push(card);
      } catch {
        /* кусок битый — пропускаем */
      }
    }
  }
  if (!cards.length) return null;
  return { title, cards };
}

function lessonSystem(subject, paragraphs, formatText) {
  const formatBlock = formatText
    ? [
        `ОБРАЗЕЦ ОФОРМЛЕНИЯ работ по предмету «${subject}» — ОБЯЗАТЕЛЬНЫЙ ШАБЛОН для всех примеров, решений и эталонов в этом уроке:`,
        'каждое решение строй ТАК ЖЕ, как в образце: те же этапы, та же последовательность вычислений, те же подписи и расположение записей. Меняй только данные задачи.',
        '',
        formatText.slice(0, 6000),
      ].join('\n')
    : 'Оформление решений — как в школьной тетради: условие, решение по шагам, ответ в конце.';

  return [
    'Ты — школьный учитель. Составляешь персональный урок из карточек для ученика, который пропустил занятия. Ученик проходит карточки по порядку: сначала разбирается в объяснениях, потом смотрит примеры, потом решает практику сам.',
    `Предмет: «${subject}». Пропущенные параграфы/темы: ${paragraphs.join(', ') || 'не указаны — покрой тему целиком по предмету'}.`,
    formatBlock,
    ANSWER_FORMAT_RULES,
    'Ответь СТРОГО одним JSON-объектом. Без пояснений вокруг, без ```json, без текста до или после.',
    'Структура: {"title":"короткое название урока","cards":[карточка1, карточка2, ...]}',
    'Типы карточек:',
    '- {"type":"learn","title":"...","content":"..."} — что надо ВЫУЧИТЬ/ЗАЗУБРИТЬ: определения, формулы, правила — списком, ёмко, по делу.',
    '- {"type":"method","title":"...","content":"..."} — КАК РЕШАТЬ задачи этой темы: пошаговый алгоритм, что на что смотреть, типичные приёмы.',
    '- {"type":"example","title":"...","content":"..."} — пример: условие задачи и ПОЛНОЕ решение по шагам — строго по ОБРАЗЦУ ОФОРМЛЕНИЯ (см. выше), с чертежом/схемой-SVG где без них не обойтись.',
    '- {"type":"practice","title":"...","question":"...","answer":"...","solution":"..."} — практика: question — задание для ученика, answer — краткий верный ответ (1–2 значения для авто-проверки), solution — эталонное решение по шагам по образцу оформления.',
    'Требования к уроку:',
    '- Начало урока — не меньше 5 карточек подряд объяснений (learn и method): что выучить, какие формулы и правила запомнить, как решать такого рода задачи.',
    '- Дальше примеры (example) и практика (practice); можно чередовать пачками.',
    '- МИНИМУМ: 3 карточки с пояснениями (learn/method), 3 example и 3 practice. Это минимум — не останавливайся на нём.',
    '- Карточек может быть сколько угодно — 20, 50, 100 и больше: чем полнее тема, тем больше карточек. Покрой ВСЕ виды задач темы, все формулы и правила параграфа.',
    '- Не зацикливайся: каждый пример и каждая практика — РАЗНАЯ задача (разные данные, разные типы условий), не повторяй один и тот же пример или одно пояснение слово в слово. Текст разнообразный и понятный, без шаблонных повторов.',
    '- content/question/solution пиши markdown; для формул и дробей — требования «Оформление ответа» выше (инлайн-SVG, без LaTeX). Внутри JSON кавычки экранируй.',
  ].join('\n\n');
}

/* Платформа обрывает вызов endpoint примерно на 30 секундах, а полный урок
   одним ответом ИИ не влезает. Поэтому урок собирается порциями: каждый
   POST /lessons/:id/generate добавляет несколько карточек и сразу сохраняет их,
   а клиент зовёт его снова, пока урок не будет готов. Прерванная сборка
   продолжается с того же места. */
const MIN_EXPLAIN = 4;
const MIN_EXAMPLE = 3;
const MIN_PRACTICE = 3;
const TARGET_CARDS = 16;
const BATCH_CARDS = 3;

function cardTypes(cards) {
  const count = (types) => cards.filter((card) => types.includes(card.type)).length;
  return {
    explain: count(['learn', 'method']),
    example: count(['example']),
    practice: count(['practice']),
  };
}

/** Чего ещё не хватает уроку. Пустой список — урок готов. */
function lessonNeeds(cards) {
  const have = cardTypes(cards);
  const needs = [];
  if (have.explain < MIN_EXPLAIN) needs.push('пояснения (learn и method): что выучить и как решать');
  if (have.example < MIN_EXAMPLE) needs.push('примеры (example) с полным решением по образцу');
  if (have.practice < MIN_PRACTICE) needs.push('практику (practice) с ответом и эталонным решением');
  if (!needs.length && cards.length < TARGET_CARDS) {
    needs.push('ещё несколько карточек других типов: новые правила, примеры и задачи');
  }
  return needs;
}

function lessonProgress(cards) {
  const have = cardTypes(cards);
  const parts = [
    Math.min(1, have.explain / MIN_EXPLAIN),
    Math.min(1, have.example / MIN_EXAMPLE),
    Math.min(1, have.practice / MIN_PRACTICE),
    Math.min(1, cards.length / TARGET_CARDS),
  ];
  const value = (parts.reduce((sum, part) => sum + part, 0) / parts.length) * 100;
  return lessonNeeds(cards).length ? Math.max(3, Math.min(97, Math.round(value))) : 100;
}

function parseCards(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function cardKey(card) {
  return `${card.type}|${(card.question || card.content || '').slice(0, 80)}`;
}

function lessonToApi(row, withCards) {
  const cards = parseCards(row.cards);
  const base = {
    id: row.id,
    user_id: String(row.userId),
    subject: row.subject || '',
    paragraph: row.paragraph || '',
    title: row.title || '',
    pending: lessonNeeds(cards).length > 0,
    progress: lessonProgress(cards),
    created_at: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt || ''),
    updated_at: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt || ''),
  };
  if (withCards) return { ...base, cards };
  return { ...base, cards: cards.length, count: cards.length };
}

async function ownLesson(userId, id) {
  const row = await db.select().from(lessons).where(eq(lessons.id, id)).get();
  if (!row || row.userId !== userId) throw new EndpointError('Урок не найден', { code: 'NOT_FOUND' });
  return row;
}

export async function listLessons(userId) {
  const rows = await db
    .select()
    .from(lessons)
    .where(eq(lessons.userId, userId))
    .orderBy(desc(lessons.createdAt))
    .all();
  return rows.map((row) => lessonToApi(row, false));
}

export async function getLesson(userId, id) {
  return lessonToApi(await ownLesson(userId, id), true);
}

export async function saveLessonCards(userId, id, body = {}) {
  if (!Array.isArray(body.cards)) throw new EndpointError('cards должен быть массивом', { code: 'BAD_CARDS' });
  await ownLesson(userId, id);
  await db
    .update(lessons)
    .set({ cards: JSON.stringify(body.cards).slice(0, 900000), updatedAt: new Date() })
    .where(and(eq(lessons.id, id), eq(lessons.userId, userId)))
    .run();
  return { ok: true };
}

export async function deleteLesson(userId, id) {
  await ownLesson(userId, id);
  await db.delete(lessons).where(and(eq(lessons.id, id), eq(lessons.userId, userId))).run();
  return { ok: true };
}

/** Создаёт пустой урок: карточки приходят порциями через generateLesson. */
export async function createLesson(userId, body = {}) {
  const subject = str(body.subject).slice(0, 80);
  const paragraphs = (Array.isArray(body.paragraphs) ? body.paragraphs : [])
    .map((item) => str(item).slice(0, 200))
    .filter(Boolean)
    .slice(0, 20);
  if (!subject) throw new EndpointError('Укажи предмет', { code: 'NO_SUBJECT' });

  const now = new Date();
  const row = {
    id: randomId('les'),
    userId,
    subject,
    paragraph: paragraphs.join(', '),
    title: subject,
    cards: '[]',
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(lessons).values(row).run();
  return lessonToApi(row, true);
}

/** Одна порция урока: не больше 4 карточек за вызов, чтобы уложиться в лимит времени. */
export async function generateLesson(userId, id) {
  const row = await ownLesson(userId, id);
  const cards = parseCards(row.cards);
  const needs = lessonNeeds(cards);
  if (!needs.length) return { lesson: lessonToApi(row, true), done: true, progress: 100, added: 0 };

  const paragraphs = String(row.paragraph || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const formatText = await loadFormatText(userId, row.subject, paragraphs);
  const excerpts = await textbookExcerpts(userId, row.subject, paragraphs);
  const system =
    lessonSystem(row.subject, paragraphs, formatText) +
    '\n\n' +
    (excerpts.length
      ? 'Опирайся на эти фрагменты учебника, не выдавай их за полное издание:\n' + excerpts.join('\n\n')
      : 'Текст учебника не найден: не утверждай, что урок соответствует конкретным страницам или изданию. Не придумывай содержание параграфов.');

  const existing = cards
    .slice(-14)
    .map((card) => `- ${card.type}: ${(card.title || card.question || card.content || '').slice(0, 90)}`)
    .join('\n');
  const userMessage = [
    `Собери очередную часть урока по предмету «${row.subject}»${paragraphs.length ? `, тема: ${paragraphs.join(', ')}` : ''}.`,
    `В уроке уже ${cards.length} карточек. Не хватает: ${needs.join('; ')}.`,
    `Сгенерируй РОВНО ${BATCH_CARDS} новых карточек, которые закрывают нехватку. Все карточки — разные, без повторов.`,
    'Пиши ёмко: content — до 900 символов, solution — до 800 символов, question — до 400 символов, title — до 60. Лучше короче, но по делу: не растягивай объяснения и решения.',
    existing ? `Уже есть (НЕ повторяй эти темы и задачи):\n${existing}` : '',
    'Ответ СТРОГО JSON вида {"title":"...","cards":[...]} без пояснений и ```json.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const { text } = await askLlm({
    maxTokens: 4000,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: userMessage },
    ],
  });

  // Обрезанный ответ разбираем по целым карточкам: уже собранное не теряем.
  const parsed = parseLessonJson(text);
  const known = new Set(cards.map(cardKey));
  const added = [];
  for (const card of parsed?.cards || []) {
    const key = cardKey(card);
    if (known.has(key)) continue;
    known.add(key);
    added.push(card);
  }

  const next = [...cards, ...added].slice(0, 40);
  const now = new Date();
  const freshTitle =
    parsed?.title && (row.title === row.subject || !row.title) ? parsed.title.slice(0, 200) : row.title;
  await db
    .update(lessons)
    .set({ cards: JSON.stringify(next), title: freshTitle, updatedAt: now })
    .where(and(eq(lessons.id, id), eq(lessons.userId, userId)))
    .run();

  const fresh = { ...row, cards: JSON.stringify(next), title: freshTitle, updatedAt: now };
  return {
    lesson: lessonToApi(fresh, true),
    done: lessonNeeds(next).length === 0,
    progress: lessonProgress(next),
    added: added.length,
  };
}

/** Проверка ответа на практику ИИ; после 3 ошибок — подсказка. */
export async function checkLesson(userId, id, body = {}) {
  const index = Number(body.index);
  const answerText = str(body.answer);
  const errors = Number(body.errors) || 0;
  const hintMode = Boolean(body.hint);
  if (!Number.isInteger(index) || !answerText) {
    throw new EndpointError('Нет ответа или номера карточки', { code: 'BAD_INPUT' });
  }
  const lesson = await ownLesson(userId, id);
  const cards = JSON.parse(lesson.cards || '[]');
  const card = cards?.[index];
  if (!card || card.type !== 'practice') {
    throw new EndpointError('Это не карточка практики', { code: 'NOT_PRACTICE' });
  }

  const paragraphs = String(lesson.paragraph || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const formatText = await loadFormatText(userId, lesson.subject, paragraphs);
  const system = [
    'Ты проверяешь ответы ученика на практике в уроке по школьному предмету.',
    formatText
      ? `ОБРАЗЕЦ ОФОРМЛЕНИЯ работ (для понимания эталона, сам образец НЕ цитируй целиком):\n${formatText.slice(0, 3000)}`
      : '',
    'Ответь СТРОГО одним JSON-объектом без пояснений: {"correct":true|false,"feedback":"...","hint":"..."}',
    '- correct — верен ли ответ ученика по смыслу (форматные мелочи не важны).',
    '- feedback — 1–3 предложения: при верном — короткое подтверждение; при неверном — что конкретно не так, БЕЗ готового полного решения.',
    hintMode
      ? '- РЕЖИМ ПОДСКАЗКИ: ученик ошибся 3 раза. В hint — полезная наводка: с какого шага начать, какое правило/формулу вспомнить, где его ошибка. НЕ выдавай готовый ответ целиком — только направь. feedback можешь оставить пустым.'
      : '- hint оставь пустым "".',
  ]
    .filter(Boolean)
    .join('\n\n');

  const { text } = await askLlm({
    maxTokens: 1200,
    messages: [
      { role: 'system', content: system },
      {
        role: 'user',
        content: [
          `Урок: ${lesson.title}`,
          `Вопрос: ${card.question}`,
          card.answer ? `Правильный ответ: ${card.answer}` : '',
          card.solution ? `Эталонное решение (для проверки): ${card.solution.slice(0, 2500)}` : '',
          hintMode
            ? `Ошибок уже: ${errors}. Выдай подсказку, что не так.`
            : `Попытка ученика (ошибок было: ${errors}). Ответ ученика: ${answerText}`,
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ],
  });

  const parsed = (() => {
    const match = String(text || '').match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  })();
  const correct = Boolean(parsed?.correct);
  return {
    correct,
    feedback: str(parsed?.feedback) || (correct ? 'Верно!' : 'Есть ошибка — попробуй ещё раз.'),
    hint: hintMode ? str(parsed?.hint) : '',
  };
}

/** Вопрос ученика к ИИ по любой карточке урока. */
export async function askLesson(userId, id, body = {}) {
  const index = Number(body.index);
  const question = str(body.question);
  if (!Number.isInteger(index) || !question) {
    throw new EndpointError('Нет вопроса', { code: 'NO_QUESTION' });
  }
  const lesson = await ownLesson(userId, id);
  const cards = JSON.parse(lesson.cards || '[]');
  const card = cards?.[index];
  if (!card) throw new EndpointError('Карточка не найдена', { code: 'NOT_FOUND' });

  const paragraphs = String(lesson.paragraph || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const formatText = await loadFormatText(userId, lesson.subject, paragraphs);
  const system = [
    'Ты — помощник школьника на уроке из карточек. Ученик читает карточку и спрашивает о непонятном. Отвечай подробно, но по делу: раскрывай именно его вопрос, с примерами где нужно.',
    `Оформление ответа:\n${ANSWER_FORMAT_RULES}`,
    formatText
      ? `Оформление работ по предмету «${lesson.subject}» (соблюдай для примеров решений):\n${formatText.slice(0, 4000)}`
      : '',
    'Не выдавай готовый ответ на практику без его вопроса — отвечай на заданный вопрос.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const cardContext =
    card.type === 'practice'
      ? `Карточка «Практика»: ${card.question}${card.solution ? `\nЭталонное решение (не выдавай целиком, если не просят): ${card.solution.slice(0, 1500)}` : ''}`
      : `Карточка «${card.title || card.type}»:\n${(card.content || '').slice(0, 4000)}`;

  const { text } = await askLlm({
    maxTokens: 1500,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: `${cardContext}\n\nВопрос ученика: ${question}` },
    ],
  });
  return { answer: text };
}
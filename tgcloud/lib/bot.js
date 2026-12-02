/* Текстовый Telegram-бот «Училкин» на Telegram Serverless.

   Вся бизнес-логика живёт в lib/rpc.js — том же обработчике, который вызывает
   Mini App. Бот лишь рисует текстовые экраны и передаёт запросы туда через
   синтетический ctx.initData, поэтому данные, чаты, классы и учебники общие.

   Мини-приложение остаётся альтернативным входом: кнопка «Mini App» есть в
   каждом меню, а настройки и история те же самые. */

import { api, db } from 'sdk';
import { eq } from 'sdk/db';
import { botSessions } from '../schema.js';
import { APP_URL, MAX_BOOK_PART_BYTES } from './config.js';
import rpc from './rpc.js';
import {
  E,
  screenMarkdown,
  sendScreen,
  editScreen,
  sendAnswer,
  sendPlainText,
  deleteMessage,
  coverForScreen,
} from './ui.js';

/* ----------------------------- базовые утилиты ----------------------------- */

const KR_PROMPT =
  'Ответы на задания типа 1-А,Б,В или Г отвечай коротко и в столбик: 1. А, 2. Б, 3. В. ' +
  'Задания, в которых нужно решение, решай по шагам, как оформляют в тетради, с формулами и чертежами. ' +
  'Если указан номер варианта — начни ответ строкой «Вариант N».';

const DEFAULT_SUBJECTS = [
  'Математика',
  'Русский язык',
  'Физика',
  'Химия',
  'Биология',
  'История',
  'Английский язык',
];

const HELP = {
  title: 'Помощь',
  icon: E.question,
  body: [
    '**Как спросить**',
    '— пришли задание текстом;',
    '— отправь фото страницы или тетради;',
    '— выбери готовый учебник в каталоге — по нему ищу теорию и задания.',
    '',
    '**Что внутри**',
    `${E.chat} чаты с историей · ${E.book} учебники`,
    `${E.lesson} уроки-карточки · ${E.test} контрольные класса`,
    `${E.people} класс и профиль · ${E.gear} настройки`,
    '',
    '**Команды**',
    '`/new` `/chats` `/books` `/catalog` `/lessons` `/krs` `/class` `/settings` `/app`',
    '',
    'Без пароля от МЭШ и без готовых ответов: разбираю решение и объясняю шаги.',
  ].join('\n'),
};

const WELCOME = {
  title: 'Училкин',
  icon: E.bot,
  body: [
    'Репетитор по школьным предметам. Пришли задание текстом или фото — разберу по шагам и объясню.',
    '',
    `**Всё под рукой:** чаты, учебники, уроки, контрольные и класс. ${E.rocket} Mini App — тот же аккаунт и та же история.`,
  ].join('\n'),
};

function esc(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function errText(err) {
  const raw = String(err?.message || err?.description || '').trim();
  return raw || 'Не получилось выполнить запрос. Попробуй ещё раз.';
}

function errCode(err) {
  return String(err?.parameters?.code || err?.code || '');
}

function clip(text, limit) {
  return String(text || '').length > limit
    ? `${String(text).slice(0, limit)}\n\n_Продолжение — в Mini App._`
    : String(text || '');
}

function splitText(text, limit) {
  const raw = String(text || '');
  if (raw.length <= limit) return [raw];
  const out = [];
  let rest = raw;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

function preview(content, limit) {
  return String(content || '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/** Вызов того же обработчика, что и у Mini App. */
async function call(tg, path, method = 'GET', body) {
  return rpc(
    { path, method, body },
    { initData: { user: tg, auth_date: Math.floor(Date.now() / 1000) } },
  );
}

/** Telegram может ответить 400 «message is not modified» — это не ошибка. */
async function sendApi(method, payload) {
  try {
    return await api[method](payload);
  } catch (err) {
    const description = String(err?.description || err?.message || '');
    if (/message is not modified/i.test(description)) return true;
    console.warn(`[bot] ${method}: ${description.slice(0, 160)}`);
    return null;
  }
}

/* -------------------------------- сессии -------------------------------- */

async function loadSession(tgId) {
  let row = await db.select().from(botSessions).where(eq(botSessions.tgId, tgId)).get();
  if (!row) {
    await db
      .insert(botSessions)
      .values({ tgId, chatId: null, state: '', data: '{}' })
      .onConflictDoNothing()
      .run();
    row = await db.select().from(botSessions).where(eq(botSessions.tgId, tgId)).get();
  }
  let data = {};
  try {
    data = JSON.parse(row?.data || '{}');
  } catch {
    data = {};
  }
  return {
    tgId,
    chatId: row?.chatId ?? null,
    state: row?.state || '',
    data: data && typeof data === 'object' ? data : {},
  };
}

async function saveSession(session) {
  await db
    .update(botSessions)
    .set({
      chatId: session.chatId ?? null,
      state: session.state || '',
      data: JSON.stringify(session.data || {}),
      updatedAt: new Date(),
    })
    .where(eq(botSessions.tgId, session.tgId))
    .run();
}

/* ------------------------------- клавиатуры ------------------------------- */

function appRow() {
  return APP_URL ? [{ text: `${E.rocket} Открыть Mini App`, app: APP_URL, style: 'success' }] : null;
}

function menuRows() {
  const rows = [
    [{ text: `${E.brain} Решить задачу`, cb: 'new', style: 'primary' }],
    [
      { text: `${E.chat} Мои чаты`, cb: 'chats' },
      { text: `${E.book} Учебники`, cb: 'books' },
    ],
    [
      { text: `${E.lesson} Уроки`, cb: 'lessons' },
      { text: `${E.test} Контрольные`, cb: 'krs' },
    ],
    [
      { text: `${E.people} Класс`, cb: 'class' },
      { text: `${E.gear} Настройки`, cb: 'settings' },
    ],
  ];
  const app = appRow();
  if (app) rows.push(app);
  rows.push([{ text: `${E.question} Помощь`, cb: 'help', style: 'link' }]);
  return rows;
}

function backRows() {
  return [
    [
      { text: `${E.back} Меню`, cb: 'menu' },
      { text: `${E.brain} Новое задание`, cb: 'new', style: 'primary' },
    ],
  ];
}

function chatRows(chatId, isKr = false) {
  const rows = [
    [{ text: `${E.edit} Теги чата`, cb: `chatmenu:${chatId}`, style: 'primary' }],
  ];
  if (isKr) {
    rows.push([
      { text: `${E.target} Опубликовать вариант`, cb: `pubvar:${chatId}` },
      { text: `${E.folder} Варианты класса`, cb: `vars:${chatId}` },
    ]);
  }
  rows.push([{ text: `${E.back} На главную`, cb: 'menu' }]);
  return rows;
}

/** Старый inline-keyboard → строки нового вида (с цветами и премиум-иконками). */
function rowsFromKeyboard(keyboard) {
  if (!keyboard) return [];
  if (Array.isArray(keyboard)) return keyboard;
  const raw = keyboard.inline_keyboard || [];
  return raw.map((row) =>
    row.map((b) => {
      const text = String(b.text || '');
      const cb = b.callback_data;
      let style = b.style;
      if (!style) {
        if (b.web_app) style = 'success';
        else if (cb === 'new') style = 'primary';
        else if (/удал/i.test(text) || /^(del|bookdel)/.test(String(cb || ''))) style = 'danger';
      }
      return {
        text: String(b.text || ''),
        cb,
        url: b.url,
        app: b.web_app?.url,
        style,
      };
    }),
  );
}

/* ---------------------------- «живой» экран ---------------------------- */

const HEAD_RE =
  /^([\p{Extended_Pictographic}][\p{Extended_Pictographic}\uFE0F\u200D\s]*?)?\s*<b>([\s\S]*?)<\/b>\s*([\s\S]*)$/u;

/** Старый текст «эмодзи <b>Заголовок</b>» → заголовок + тело. */
function splitScreen(text) {
  const raw = String(text || '').trim();
  const m = raw.match(HEAD_RE);
  if (!m) return { body: raw };
  return { icon: (m[1] || '').trim(), title: m[2].trim(), body: (m[3] || '').trim() };
}

function currentScreen(ctx) {
  return Number(ctx.session.data.screen_id) || 0;
}

/** Помним id последних экранов: их можно безопасно удалять, ответы ИИ — нет. */
function screenHistory(ctx) {
  const list = Array.isArray(ctx.session.data.screens) ? ctx.session.data.screens : [];
  return list.map(Number).filter(Boolean);
}

async function rememberScreen(ctx, id) {
  const list = screenHistory(ctx);
  const next = id && !list.includes(Number(id)) ? [...list, Number(id)].slice(-30) : list;
  ctx.session.data.screens = next;
  const changed =
    Number(ctx.session.data.screen_id) !== Number(id || 0) ||
    next.length !== list.length;
  if (!changed) return;
  ctx.session.data.screen_id = id || 0;
  await saveSession(ctx.session);
}

/**
 * Нарисовать экран. В чате живёт один экран: навигация редактирует его на месте,
 * а если пользователь нажал кнопку на старом сообщении — старое убираем,
 * новое показываем внизу.
 */
async function paint(ctx, screen, editId) {
  const rows = screen.rows || [];
  const markdown = screenMarkdown({
    ...screen,
    rows,
    image: screen.image || coverForScreen(screen),
  });
  const current = currentScreen(ctx);
  const wanted = Number(editId) || 0;
  const known = screenHistory(ctx);

  if (wanted && current && wanted === current) {
    if (await editScreen(ctx.chatId, current, markdown, rows)) return;
    await deleteMessage(ctx.chatId, current);
  } else {
    if (current) await deleteMessage(ctx.chatId, current);
    // Удаляем нажатую кнопку, только если это был наш экран, а не ответ ИИ.
    if (wanted && wanted !== current && known.includes(wanted)) {
      await deleteMessage(ctx.chatId, wanted);
    }
  }

  const sent = await sendScreen(ctx.chatId, markdown, rows);
  if (sent?.message_id) await rememberScreen(ctx, sent.message_id);
}

async function sendMenu(ctx, text, keyboard, editMessageId, override) {
  const rows = rowsFromKeyboard(keyboard);
  const base = text && typeof text === 'object' ? { ...text } : splitScreen(text);
  const screen = override || { ...base, rows };
  await paint(ctx, screen, editMessageId);
}

/** Короткое служебное сообщение (ошибка, подтверждение). */
async function say(ctx, text, keyboard) {
  const rows = rowsFromKeyboard(keyboard);
  await sendPlainText(ctx.chatId, text, rows);
}

/* ------------------------------- rich-ответ ------------------------------- */

async function sendRich(ctx, answer, model, chatIdDb, isKr = false) {
  // SVG не вырезаем здесь: sendAnswer сам превращает чертежи в фото и ставит
  // их по месту. Подсказка про Mini App остаётся только запасным путём —
  // на случай, если рендер чертежа не удался.
  const rows = chatIdDb ? chatRows(chatIdDb, isKr) : [];
  const text = String(answer || '').trim();
  await sendAnswer(ctx.chatId, text || 'Не удалось получить текст ответа.', model, {
    rows,
  });
  // Ответ — отдельное сообщение: следующее меню отправится новым, ниже ответа.
  await rememberScreen(ctx, 0);
}

/* --------------------------- «печатает» в чате --------------------------- */

async function showThinking(ctx) {
  await sendApi('sendChatAction', { chat_id: ctx.chatId, action: 'typing' });
}

/* ------------------------------- разделы ------------------------------- */

async function subjectsFor(ctx) {
  try {
    const data = await call(ctx.tg, '/materials/textbooks');
    const set = new Set();
    for (const book of data?.textbooks || []) {
      if (book?.subject) set.add(String(book.subject));
    }
    if (set.size) return [...set].sort((a, b) => a.localeCompare(b, 'ru'));
  } catch {
    /* без книг покажем обычные предметы */
  }
  return [...DEFAULT_SUBJECTS];
}

async function showMenu(ctx, edit) {
  await paint(ctx, { ...WELCOME, rows: menuRows() }, edit);
}

async function showChats(ctx, edit) {
  let chats = [];
  try {
    chats = (await call(ctx.tg, '/chats'))?.chats || [];
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: errText(err), rows: backRows() },
      edit,
    );
    return;
  }
  if (!chats.length) {
    await paint(
      ctx,
      {
        title: 'Мои чаты',
        icon: E.chat,
        body: 'Пока пусто. Начни с задания — диалог сохранится сам и появится здесь.',
        rows: [
          [{ text: `${E.brain} Решить задачу`, cb: 'new', style: 'primary' }],
          ...backRows(),
        ],
      },
      edit,
    );
    return;
  }
  const rows = chats.slice(0, 12).map((chat) => [
    {
      text: `${chat.subject || 'Без предмета'} · ${chat.kind === 'kr' ? 'контрольная' : 'чат'}`.slice(0, 52),
      cb: `chat:${chat.id}`,
    },
    { text: `${E.trash}`, cb: `del:${chat.id}`, style: 'danger' },
  ]);
  rows.push([
    { text: `${E.brain} Новый чат`, cb: 'new', style: 'primary' },
    { text: `${E.back} Меню`, cb: 'menu' },
  ]);
  await paint(
    ctx,
    {
      title: 'Мои чаты',
      icon: E.chat,
      body: `Диалогов: **${chats.length}**. Открой нужный — продолжим с того же места.`,
      rows,
    },
    edit,
  );
}

async function openChat(ctx, chatId) {
  let data;
  try {
    data = await call(ctx.tg, `/chats/${chatId}`);
  } catch {
    await paint(
      ctx,
      {
        title: 'Чат не найден',
        icon: E.warn,
        body: 'Возможно, он удалён. Открой список чатов и выбери другой.',
        rows: backRows(),
      },
      ctx.messageId,
    );
    return;
  }
  const chat = data.chat;
  ctx.session.chatId = chat.id;
  ctx.session.state = '';
  await saveSession(ctx.session);

  const messages = data.messages || [];
  const tail = messages
    .slice(-6)
    .map((message) => {
      const who = message.role === 'assistant' ? `${E.brain} Училкин` : `${E.people} Ты`;
      const text = preview(message.content, 400);
      return `**${who}:** ${esc(text)}`;
    })
    .join('\n\n');

  await paint(ctx, {
    title: `${chat.subject || 'Без предмета'}${chat.kind === 'kr' ? ' · контрольная' : ''}`,
    icon: chat.kind === 'kr' ? E.test : E.chat,
    body: [
      tail || 'Сообщений пока нет — задай первый вопрос.',
      '',
      'Напиши следующий вопрос текстом или пришли фото — продолжу этот диалог.',
    ].join('\n'),
    rows: chatRows(chat.id, chat.kind === 'kr'),
  });
}

/** Теги чата: предмет и параграфы, которые ИИ использует для поиска по учебникам. */
async function showChatTags(ctx, chatId, editId) {
  let chat;
  try {
    chat = (await call(ctx.tg, `/chats/${chatId}`))?.chat;
  } catch {
    chat = null;
  }
  if (!chat) {
    await paint(
      ctx,
      {
        title: 'Чат не найден',
        icon: E.warn,
        body: 'Возможно, он удалён.',
        rows: backRows(),
      },
      editId,
    );
    return;
  }
  ctx.session.chatId = chat.id;
  await saveSession(ctx.session);

  const paragraphs = Array.isArray(chat.paragraphs) ? chat.paragraphs : [];
  const body = [
    `**Предмет:** ${esc(chat.subject || 'не выбран')}`,
    `**Параграфы:** ${paragraphs.length ? esc(paragraphs.join(', ')) : 'не выбраны'}`,
    '',
    'Теги помогают ИИ искать нужное в учебниках. Их можно менять в любой момент.',
  ].join('\n');

  const rows = [
    [{ text: `${E.book} Предмет`, cb: `tagsubj:${chat.id}`, style: 'primary' }],
    [{ text: `${E.edit} Параграфы`, cb: `tagpara:${chat.id}` }],
  ];
  if (chat.kind === 'kr') {
    rows.push([
      { text: `${E.target} Опубликовать вариант`, cb: `pubvar:${chat.id}` },
      { text: `${E.folder} Варианты класса`, cb: `vars:${chat.id}` },
    ]);
  }
  rows.push([
    { text: `${E.chat} К чату`, cb: `chat:${chat.id}` },
    { text: `${E.back} На главную`, cb: 'menu' },
  ]);
  await paint(ctx, { title: 'Теги чата', icon: E.edit, body, rows }, editId);
}

async function showSubjects(ctx, mode, editId, hint = '') {
  const subjects = await subjectsFor(ctx);
  if (mode === 'new') subjects.push('Без предмета');
  ctx.session.data.subjects = subjects;

  // Выбор живёт в сессии: пункт подсвечивается синим, «Сохранить» применяет.
  const pick = ctx.session.data.pick;
  const selected = pick && pick.mode === mode ? Number(pick.index) : -1;
  ctx.session.data.pick = { mode, index: selected };
  await saveSession(ctx.session);

  const rows = [];
  for (let i = 0; i < subjects.length; i += 2) {
    rows.push(
      subjects.slice(i, i + 2).map((subject, j) => ({
        text: subject.slice(0, 32),
        cb: `subj:${mode}:${i + j}`,
        style: i + j === selected ? 'primary' : undefined,
      })),
    );
  }
  rows.push([{ text: `${E.edit} Свой предмет`, cb: `subj:${mode}:-1` }]);
  rows.push([{ text: `${E.ok} Сохранить`, cb: 'subjsave', style: 'success' }]);
  rows.push([
    {
      text: `${E.back} Назад`,
      cb:
        mode === 'chat'
          ? ctx.session.chatId
            ? `chatmenu:${ctx.session.chatId}`
            : 'chats'
          : mode === 'kr'
            ? 'krs'
            : 'menu',
    },
  ]);

  const screen =
    mode === 'chat'
      ? {
          title: 'Предмет этого чата',
          icon: E.book,
          body: 'Выбери предмет — ИИ будет искать задание и теорию по твоим учебникам.',
        }
      : mode === 'default'
        ? {
            title: 'Предмет по умолчанию',
            icon: E.book,
            body: 'С него будет начинаться каждый новый чат.',
          }
        : mode === 'kr'
          ? {
              title: 'Новая контрольная',
              icon: E.test,
              body: 'Выбери предмет — контрольная станет общей для класса.',
            }
          : {
              title: 'Новый чат',
              icon: E.brain,
              body: 'Выбери предмет, чтобы ИИ искал задание в твоих учебниках.',
            };
  const body = hint ? `${screen.body}\n\n${hint}` : screen.body;
  await paint(ctx, { ...screen, body, rows }, editId);
}

/** Применить выбранный предмет: настройки, контрольная, чат или новый чат. */
async function applySubject(ctx, mode, subject, messageId) {
  ctx.session.data.pick = null;
  await saveSession(ctx.session);

  if (mode === 'default') {
    try {
      await call(ctx.tg, '/settings', 'PATCH', { default_subject: subject });
      await showSettings(ctx, messageId);
    } catch (err) {
      await paint(
        ctx,
        { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
        messageId,
      );
    }
    return;
  }

  if (mode === 'kr') {
    ctx.session.state = 'kr_due';
    ctx.session.data.kr_subject = subject;
    await saveSession(ctx.session);
    await paint(
      ctx,
      {
        title: `Контрольная · ${subject}`,
        icon: E.test,
        body: 'Укажи дату в формате **ГГГГ-ММ-ДД** или пропусти шаг.',
        rows: [
          [{ text: `${E.target} Пропустить дату`, cb: 'krdue_skip', style: 'primary' }],
          [{ text: `${E.back} Назад`, cb: 'krs' }],
        ],
      },
      messageId,
    );
    return;
  }

  if (mode === 'chat' && ctx.session.chatId) {
    try {
      await call(ctx.tg, `/chats/${ctx.session.chatId}`, 'PATCH', { subject });
      ctx.session.data.subject = subject;
      await saveSession(ctx.session);
      await showChatTags(ctx, ctx.session.chatId, messageId);
      return;
    } catch {
      /* чат пропал — создадим новый */
    }
  }

  try {
    ctx.session.data.subject = subject;
    const chat = await createChat(ctx, subject);
    ctx.session.chatId = chat.id;
    ctx.session.state = '';
    await saveSession(ctx.session);
    await paint(
      ctx,
      {
        title: subject ? `Новый чат · ${subject}` : 'Новый чат',
        icon: E.brain,
        body: 'Пришли задание текстом или фото — решу по шагам.',
        rows: chatRows(chat.id),
      },
      messageId,
    );
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
      messageId,
    );
  }
}

function bookStatus(book) {
  const pages = Number(book.text_pages || 0);
  if (book.index_state === 'failed') return `${E.warn} не распознан`;
  if (book.index_state === 'scanning' || book.index_state === 'uploading') {
    return `${E.clock} распознаётся${pages ? ` · ${pages} стр.` : ''}`;
  }
  return pages ? `${E.ok} ${pages} стр.` : `${E.ok} готов`;
}

async function showBooks(ctx, edit) {
  let personal = [];
  let picked = [];
  try {
    const all = (await call(ctx.tg, '/materials/textbooks'))?.textbooks || [];
    personal = all.filter((book) => !book.catalog);
    picked = (await call(ctx.tg, '/catalog/selected'))?.books || [];
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: errText(err), rows: backRows() },
      edit,
    );
    return;
  }

  const rows = [];
  for (const book of picked.slice(0, 8)) {
    rows.push([
      {
        text: `${E.ok} ${book.title}`.slice(0, 64),
        cb: `book:${book.book_id}`,
      },
    ]);
  }
  rows.push([{ text: `${E.plus} Выбрать из каталога`, cb: 'catalog', style: 'primary' }]);
  if (personal.length) {
    rows.push([{ text: `${E.folder} Свои PDF · ${personal.length}`, cb: 'bookown' }]);
  }
  rows.push([
    { text: `${E.back} Меню`, cb: 'menu' },
    { text: `${E.brain} Новое задание`, cb: 'new' },
  ]);

  const body = picked.length
    ? `Выбрано учебников: **${picked.length}**. Они уже участвуют в ответах: открыть книгу или задать вопрос по предмету можно отсюда.`
    : 'Выбери готовый учебник из каталога — ИИ уже разобрал в нём параграфы и номера задач. Скачивать PDF не нужно.';

  await paint(
    ctx,
    {
      title: 'Учебники',
      icon: E.book,
      body,
      rows,
    },
    edit,
  );
}

/** Свои загрузки — запасной путь, когда книги нет в каталоге. */
async function showOwnBooks(ctx, edit) {
  let books = [];
  try {
    const all = (await call(ctx.tg, '/materials/textbooks'))?.textbooks || [];
    books = all.filter((book) => !book.catalog);
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: errText(err), rows: backRows() },
      edit,
    );
    return;
  }
  const rows = books.slice(0, 12).map((book) => [
    {
      text: `${book.subject || 'Без предмета'} · ${book.name}`.slice(0, 64),
      cb: `book:${book.id}`,
    },
  ]);
  rows.push([{ text: `${E.plus} Добавить PDF`, cb: 'bookadd', style: 'primary' }]);
  rows.push([{ text: `${E.back} Учебники`, cb: 'books' }]);
  await paint(
    ctx,
    {
      title: 'Свои учебники',
      icon: E.folder,
      body: books.length
        ? `Загружено: **${books.length}**. Если книги нет в каталоге — пришли PDF, и ИИ будет искать по нему.`
        : 'Пока нет своих PDF. Добавь учебник документом — до 12 МБ. Книга больше? Открой Mini App: там загрузка идёт частями.',
      rows,
    },
    edit,
  );
}

/* ------------------------------ каталог ------------------------------ */

async function showCatalogGrades(ctx, edit) {
  let grade = 0;
  try {
    grade = Number((await call(ctx.tg, '/learning/profile'))?.profile?.grade || 0);
  } catch {
    grade = 0;
  }
  if (grade) ctx.session.data.cat_grade = grade;
  await saveSession(ctx.session);

  const rows = [];
  for (let g = 1; g <= 11; g += 2) {
    const pair = [g, g + 1].filter((n) => n <= 11);
    rows.push(
      pair.map((n) => ({
        text: `${n} класс${Number(ctx.session.data.cat_grade) === n ? ` ${E.ok}` : ''}`,
        cb: `catg:${n}`,
      })),
    );
  }
  rows.push([{ text: `${E.back} Учебники`, cb: 'books' }]);

  await paint(
    ctx,
    {
      title: 'Каталог учебников',
      icon: E.book,
      body: 'Выбери класс — покажу готовые учебники. Их не нужно скачивать: параграфы и номера задач уже разобраны.',
      rows,
    },
    edit,
  );
}

async function showCatalogSubjects(ctx, grade, edit) {
  let subjects = [];
  try {
    subjects = (await call(ctx.tg, `/catalog/subjects?grade=${grade}`))?.subjects || [];
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: errText(err), rows: backRows() },
      edit,
    );
    return;
  }
  ctx.session.data.cat_grade = grade;
  ctx.session.data.cat_subjects = subjects.map((item) => item.subject);
  await saveSession(ctx.session);

  const rows = [];
  for (let i = 0; i < subjects.length; i += 2) {
    rows.push(
      subjects.slice(i, i + 2).map((item, offset) => ({
        text: `${item.subject} · ${item.count}`,
        cb: `cats:${i + offset}`,
      })),
    );
  }
  rows.push([
    { text: `${E.back} Классы`, cb: 'catalog' },
    { text: `${E.book} Учебники`, cb: 'books' },
  ]);

  await paint(
    ctx,
    {
      title: `Каталог · ${grade} класс`,
      icon: E.book,
      body: subjects.length
        ? 'Выбери предмет. В каталоге только учебники — рабочие тетради и сборники не попадают.'
        : `Для ${grade} класса каталог ещё наполняется. Выбери другой класс или загрузи свой PDF.`,
      rows,
    },
    edit,
  );
}

async function showCatalogBooks(ctx, index, edit) {
  const subjects = Array.isArray(ctx.session.data.cat_subjects)
    ? ctx.session.data.cat_subjects
    : [];
  const subject = String(subjects[index] || '');
  const grade = Number(ctx.session.data.cat_grade) || 0;
  if (!subject || !grade) return showCatalogGrades(ctx, edit);

  let books = [];
  try {
    books = (
      await call(ctx.tg, `/catalog?grade=${grade}&subject=${encodeURIComponent(subject)}`)
    )?.books || [];
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: errText(err), rows: backRows() },
      edit,
    );
    return;
  }
  ctx.session.data.cat_subject_index = index;
  ctx.session.data.cat_books = books;
  await saveSession(ctx.session);

  const rows = books.slice(0, 12).map((book, i) => [
    {
      text: `${book.selected ? `${E.ok} ` : ''}${book.title}`.slice(0, 64),
      cb: `catb:${i}`,
    },
  ]);
  rows.push([
    { text: `${E.back} Предметы`, cb: `catg:${grade}` },
    { text: `${E.book} Учебники`, cb: 'books' },
  ]);

  await paint(
    ctx,
    {
      title: `${subject} · ${grade} класс`,
      icon: E.book,
      body: books.length
        ? `Книг: **${books.length}**. Нажми на учебник, чтобы посмотреть его и добавить к себе.`
        : 'По этому предмету пока нет книг.',
      rows,
    },
    edit,
  );
}

async function showCatalogBook(ctx, index) {
  const books = Array.isArray(ctx.session.data.cat_books) ? ctx.session.data.cat_books : [];
  const book = books[index];
  if (!book) return showBooks(ctx, ctx.messageId);

  const status =
    book.index_state === 'ready'
      ? `${E.ok} готов`
      : book.index_state === 'failed'
        ? `${E.warn} разбор не удался`
        : `${E.clock} размечается${book.page_count ? ` · ${book.page_count} стр.` : ''}`;
  const body = [
    `**Предмет:** ${esc(book.subject || 'не указан')}`,
    `**Автор:** ${esc(book.author || 'не указан')}`,
    `**Страниц:** ${book.page_count || '—'}`,
    `**Статус:** ${status}`,
  ].join('\n');

  const rows = [
    [
      {
        text: book.selected ? `${E.cross} Убрать из моих` : `${E.plus} Выбрать учебник`,
        cb: `catpick:${index}`,
        style: book.selected ? undefined : 'primary',
      },
    ],
  ];
  if (book.selected && book.book_id) {
    rows.push([{ text: `${E.brain} Решить по предмету`, cb: `bookask:${book.book_id}` }]);
  }
  rows.push([{ text: `${E.back} К списку`, cb: `catback:${index}` }]);

  await paint(ctx, { title: book.title, icon: E.book, body, rows });
}

async function toggleCatalogBook(ctx, index) {
  const books = Array.isArray(ctx.session.data.cat_books) ? ctx.session.data.cat_books : [];
  const book = books[index];
  if (!book) return showBooks(ctx, ctx.messageId);
  const next = !book.selected;
  try {
    const res = await call(ctx.tg, `/catalog/${book.id}/select`, 'POST', { selected: next });
    book.selected = Boolean(res?.selected);
    ctx.session.data.cat_books = books;
    await saveSession(ctx.session);
    await showCatalogBook(ctx, index);
  } catch (err) {
    await say(ctx, `⚠️ ${esc(errText(err))}`, backRows());
  }
}

async function showBook(ctx, bookId) {
  let book;
  try {
    book = (await call(ctx.tg, `/materials/textbooks/${bookId}`))?.book;
  } catch {
    book = null;
  }
  if (!book) {
    await paint(
      ctx,
      {
        title: 'Учебник не найден',
        icon: E.warn,
        body: 'Возможно, он удалён. Открой список учебников.',
        rows: backRows(),
      },
      ctx.messageId,
    );
    return;
  }
  const paragraphs = (book.paragraphs || []).length;
  const body = [
    `**Предмет:** ${esc(book.subject || 'не указан')}`,
    `**Страниц:** ${book.page_count || '—'} · распознано ${book.text_pages || 0}`,
    `**Указатель:** ${paragraphs ? `${paragraphs} параграфов` : 'ещё не построен'}`,
    `**Статус:** ${bookStatus(book)}`,
    book.index_error ? `\n${E.warn} ${esc(book.index_error)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const rows = [
    [{ text: `${E.brain} Решить по этому предмету`, cb: `bookask:${book.id}`, style: 'primary' }],
  ];
  if (book.catalog) {
    // Системная книга каталога: удалять её нельзя, можно только убрать из выбранных.
    try {
      const picked = (await call(ctx.tg, '/catalog/selected'))?.books || [];
      const item = picked.find((entry) => entry.book_id === book.id);
      if (item) rows.push([{ text: `${E.cross} Убрать из моих`, cb: `catunpick:${item.id}` }]);
    } catch {
      /* список выбранных недоступен — оставим только возврат */
    }
    rows.push([{ text: `${E.back} Учебники`, cb: 'books' }]);
  } else {
    if (book.index_state === 'failed' || book.index_state === 'scanning') {
      rows.push([{ text: `${E.refresh} Пересканировать`, cb: `rescan:${book.id}` }]);
    }
    rows.push([
      { text: `${E.trash} Удалить`, cb: `bookdel:${book.id}`, style: 'danger' },
      { text: `${E.back} Учебники`, cb: 'books' },
    ]);
  }
  await paint(ctx, { title: book.name, icon: E.book, body, rows });
}

async function showLessons(ctx, edit) {
  let lessons = [];
  try {
    lessons = (await call(ctx.tg, '/lessons'))?.lessons || [];
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: errText(err), rows: backRows() },
      edit,
    );
    return;
  }
  if (!lessons.length) {
    await paint(
      ctx,
      {
        title: 'Уроки',
        icon: E.lesson,
        body: 'Пока пусто. Урок-карточки собираются в Mini App: теория, способы, примеры и практика по параграфу.',
        rows: backRows(),
      },
      edit,
    );
    return;
  }
  const rows = lessons.slice(0, 12).map((lesson) => [
    {
      text: `${lesson.subject || 'Без предмета'} · ${lesson.title} (${lesson.count ?? 0})`.slice(0, 64),
      cb: `lesson:${lesson.id}`,
    },
  ]);
  rows.push([
    { text: `${E.back} Меню`, cb: 'menu' },
    { text: `${E.brain} Новое задание`, cb: 'new', style: 'primary' },
  ]);
  await paint(
    ctx,
    {
      title: 'Уроки',
      icon: E.lesson,
      body: `Уроков: **${lessons.length}**. Открой урок — покажу карточки и практику.`,
      rows,
    },
    edit,
  );
}

const CARD_KIND = {
  practice: { label: 'практика', icon: '🎯' },
  method: { label: 'способ', icon: '📐' },
  example: { label: 'пример', icon: '✏️' },
  learn: { label: 'теория', icon: '📖' },
};

async function showLesson(ctx, lessonId) {
  let lesson;
  try {
    lesson = (await call(ctx.tg, `/lessons/${lessonId}`))?.lesson;
  } catch {
    lesson = null;
  }
  if (!lesson) {
    await paint(
      ctx,
      {
        title: 'Урок не найден',
        icon: E.warn,
        body: 'Возможно, он удалён. Открой список уроков.',
        rows: backRows(),
      },
      ctx.messageId,
    );
    return;
  }
  const cards = Array.isArray(lesson.cards) ? lesson.cards : [];
  const blocks = [
    `**Предмет:** ${esc(lesson.subject || '—')}`,
    lesson.paragraph ? `**Параграф:** ${esc(lesson.paragraph)}` : '',
    `**Карточек:** ${cards.length}`,
  ].filter(Boolean);

  for (const [i, card] of cards.slice(0, 10).entries()) {
    const kind = CARD_KIND[String(card.type || 'learn')] || CARD_KIND.learn;
    const text = preview(card.content || card.question || '', 1200);
    blocks.push('');
    blocks.push(`### ${i + 1}. ${esc(card.title || kind.label)}`);
    blocks.push(`_${kind.label}_`);
    if (text) blocks.push(esc(text));
    if (String(card.type) === 'practice' && card.answer) {
      blocks.push(`<tg-spoiler>Ответ: ${esc(String(card.answer).slice(0, 400))}</tg-spoiler>`);
    }
  }
  if (cards.length > 10) {
    blocks.push('', `Ещё ${cards.length - 10} карточек — в Mini App.`);
  }

  const body = blocks.join('\n').slice(0, 29_000);
  await paint(ctx, {
    title: lesson.title,
    icon: E.lesson,
    body,
    rows: [
      [{ text: `${E.brain} Спросить по уроку`, cb: `lessonask:${lesson.id}`, style: 'primary' }],
      [{ text: `${E.back} Уроки`, cb: 'lessons' }],
    ],
  });
}

async function showKrs(ctx, edit) {
  let chats = [];
  try {
    chats = (await call(ctx.tg, '/chats?kind=kr'))?.chats || [];
  } catch (err) {
    await paint(
      ctx,
      { title: 'Не получилось', icon: E.warn, body: errText(err), rows: backRows() },
      edit,
    );
    return;
  }
  if (!chats.length) {
    await paint(
      ctx,
      {
        title: 'Контрольные',
        icon: E.test,
        body: 'Пока нет контрольных. Создай первую — она станет общей для класса, а решения по вариантам появятся здесь же.',
        rows: [
          [{ text: `${E.plus} Создать контрольную`, cb: 'krnew', style: 'primary' }],
          [{ text: `${E.back} Меню`, cb: 'menu' }],
        ],
      },
      edit,
    );
    return;
  }
  const rows = chats.slice(0, 12).map((chat) => [
    {
      text: `${chat.subject || 'Без предмета'}${chat.due_date ? ` · до ${chat.due_date.slice(0, 10)}` : ''}`.slice(0, 60),
      cb: `chat:${chat.id}`,
    },
  ]);
  rows.push([{ text: `${E.plus} Создать контрольную`, cb: 'krnew', style: 'primary' }]);
  rows.push([
    { text: `${E.back} Меню`, cb: 'menu' },
    { text: `${E.chat} Все чаты`, cb: 'chats' },
  ]);
  await paint(
    ctx,
    {
      title: 'Контрольные класса',
      icon: E.test,
      body: `Открыто контрольных: **${chats.length}**. Открой — решения и варианты общие для класса.`,
      rows,
    },
    edit,
  );
}

async function showProfilePrompt(ctx) {
  ctx.session.state = 'profile_name';
  ctx.session.data.name = '';
  await saveSession(ctx.session);
  await paint(ctx, {
    title: 'Профиль · 1 из 3',
    icon: E.edit,
    body: 'Напиши **имя и фамилию** через пробел — так тебя увидят одноклассники.',
    rows: backRows(),
  });
}

async function askGrade(ctx, name) {
  ctx.session.state = 'profile_grade';
  ctx.session.data.name = name;
  await saveSession(ctx.session);
  const rows = [];
  for (let grade = 1; grade <= 11; grade += 4) {
    const row = [];
    for (let n = grade; n < grade + 4 && n <= 11; n += 1) {
      row.push({ text: String(n), cb: `grade:${n}`, style: n === 5 ? 'primary' : undefined });
    }
    rows.push(row);
  }
  rows.push([{ text: `${E.back} Отмена`, cb: 'class' }]);
  await paint(ctx, {
    title: 'Профиль · 2 из 3',
    icon: E.people,
    body: `**Имя:** ${esc(name)}\n\nВыбери номер класса.`,
    rows,
  });
}

async function askLetter(ctx, grade) {
  ctx.session.state = 'profile_letter';
  ctx.session.data.grade = grade;
  await saveSession(ctx.session);
  const letters = ['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ж', 'З', 'И', 'К'];
  const rows = [];
  for (let i = 0; i < letters.length; i += 5) {
    rows.push(
      letters.slice(i, i + 5).map((letter) => ({ text: letter, cb: `letter:${letter}` })),
    );
  }
  rows.push([{ text: `${E.edit} Другая буква`, cb: 'letter:custom' }]);
  rows.push([{ text: `${E.back} Назад`, cb: 'profile' }]);
  await paint(ctx, {
    title: 'Профиль · 3 из 3',
    icon: E.people,
    body: `**Класс:** ${grade}\n\nВыбери букву.`,
    rows,
  });
}

async function finishProfile(ctx, letter) {
  const raw = String(ctx.session.data.name || '').trim();
  const grade = Number(ctx.session.data.grade || 0);
  const parts = raw.split(/\s+/).filter(Boolean);
  if (!parts.length || grade < 1 || grade > 11 || !/^[А-ЯЁA-Z]$/i.test(letter)) {
    await paint(ctx, {
      title: 'Профиль',
      icon: E.warn,
      body: 'Не хватает данных. Начни заново — имя, класс и буква.',
      rows: [[{ text: `${E.edit} Заполнить профиль`, cb: 'profile', style: 'primary' }]],
    });
    return;
  }
  const first = parts[0].slice(0, 60);
  const last = parts.slice(1).join(' ').slice(0, 60);
  let school = '';
  try {
    school = (await call(ctx.tg, '/learning/profile'))?.profile?.school || '';
  } catch {
    school = '';
  }
  try {
    await call(ctx.tg, '/learning/profile', 'PATCH', {
      first_name: first,
      last_name: last || '—',
      school,
      grade,
      letter: letter.toUpperCase(),
      show_name: false,
    });
    await call(ctx.tg, '/learning/complete', 'POST', { privacy_ack: true });
  } catch (err) {
    await paint(ctx, {
      title: 'Не получилось',
      icon: E.warn,
      body: esc(errText(err)),
      rows: backRows(),
    });
    return;
  }
  ctx.session.state = '';
  await saveSession(ctx.session);
  await paint(ctx, {
    title: 'Готово',
    icon: E.ok,
    body: `Профиль сохранён: **${esc(`${first} ${last}`.trim())}**, ${grade}${letter.toUpperCase()}.\n\nТеперь можно создать класс или войти по коду одноклассника.`,
    rows: [[{ text: `${E.people} Класс`, cb: 'class', style: 'primary' }]],
  });
}

async function showClass(ctx, edit) {
  let profile = null;
  try {
    profile = (await call(ctx.tg, '/learning/profile'))?.profile || null;
  } catch {
    profile = null;
  }
  if (!profile) {
    await paint(
      ctx,
      {
        title: 'Класс',
        icon: E.people,
        body: 'Сначала заполним профиль: имя, класс и буква. Это нужно, чтобы учебники и контрольные были общими с одноклассниками.',
        rows: [
          [{ text: `${E.edit} Заполнить профиль`, cb: 'profile', style: 'primary' }],
          [{ text: `${E.back} Меню`, cb: 'menu' }],
        ],
      },
      edit,
    );
    return;
  }

  let data = { classroom: null, members: [] };
  try {
    data = await call(ctx.tg, '/learning/class');
  } catch {
    data = { classroom: null, members: [] };
  }
  const classroom = data?.classroom || null;
  const members = (data.members || []).length || 1;
  const owner = classroom ? classroom.owner_id === String(ctx.tg.id) : false;

  const body = [
    `**Профиль:** ${esc(`${profile.first_name || ''} ${profile.last_name || ''}`.trim() || 'без имени')}`,
    `**Класс:** ${profile.grade}${profile.letter} · ${esc(profile.school || 'школа не указана')}`,
    classroom
      ? `**Участников:** ${members}${owner ? ' · ты создатель' : ''}`
      : '',
    classroom ? '' : 'Ты пока не в классе. Создай свой или войди по коду одноклассника.',
  ]
    .filter((line) => line !== '')
    .join('\n');

  const rows = [];
  if (!classroom) {
    rows.push([{ text: `${E.plus} Создать класс`, cb: 'cls_create', style: 'primary' }]);
    rows.push([{ text: `${E.key} Войти по коду`, cb: 'cls_join' }]);
  } else {
    rows.push([{ text: `${E.key} Код приглашения`, cb: 'cls_invite', style: 'primary' }]);
    if (owner) rows.push([{ text: `${E.refresh} Новый код`, cb: 'cls_newcode' }]);
    rows.push([{ text: `${E.door} Выйти из класса`, cb: 'cls_leave', style: 'danger' }]);
  }
  rows.push([
    { text: `${E.edit} Профиль`, cb: 'profile' },
    { text: `${E.back} Меню`, cb: 'menu' },
  ]);
  await paint(ctx, { title: 'Класс', icon: E.people, body, rows }, edit);
}

async function showSettings(ctx, edit) {
  let prefs = null;
  let profile = null;
  try {
    prefs = (await call(ctx.tg, '/settings'))?.settings || null;
    profile = (await call(ctx.tg, '/learning/profile'))?.profile || null;
  } catch {
    prefs = null;
  }
  const body = [
    '| Параметр | Значение |',
    '| --- | --- |',
    `| Профиль | ${profile ? `${profile.grade}${profile.letter}` : 'не заполнен'} |`,
    `| Тема | ${prefs?.theme === 'dark' ? 'тёмная' : 'светлая'} |`,
    `| Предмет по умолчанию | ${esc(prefs?.default_subject || 'не выбран')} |`,
    `| Уведомления | ${prefs?.notifications ? 'включены' : 'выключены'} |`,
  ].join('\n');
  const rows = [];
  rows.push([
    { text: `${E.edit} Сменить тему`, cb: 'theme' },
    { text: `${E.warn} Уведомления`, cb: 'notify' },
  ]);
  rows.push([{ text: `${E.book} Предмет по умолчанию`, cb: 'default_subject', style: 'primary' }]);
  rows.push([{ text: `${E.people} Профиль`, cb: 'profile' }]);
  rows.push([{ text: `${E.back} Меню`, cb: 'menu' }]);
  await paint(ctx, { title: 'Настройки', icon: E.gear, body, rows }, edit);
}

/* ------------------------------- создание ------------------------------- */

async function createChat(ctx, subject, kind = 'chat') {
  const data = await call(ctx.tg, '/chats', 'POST', { subject: subject || '', kind });
  return data.chat;
}

async function defaultSubject(ctx) {
  try {
    return String((await call(ctx.tg, '/settings'))?.settings?.default_subject || '');
  } catch {
    return '';
  }
}

async function ensureChat(ctx) {
  if (ctx.session.chatId) {
    try {
      const chat = (await call(ctx.tg, `/chats/${ctx.session.chatId}`))?.chat;
      if (chat) return chat;
    } catch {
      /* чат удалён — создадим новый */
    }
  }
  const subject = String(ctx.session.data.subject || '') || (await defaultSubject(ctx));
  const chat = await createChat(ctx, subject);
  ctx.session.chatId = chat.id;
  await saveSession(ctx.session);
  return chat;
}

/* ------------------------------- ответ ИИ ------------------------------- */

async function solve(ctx, text, attachmentIds = []) {
  let chat;
  try {
    chat = await ensureChat(ctx);
  } catch (err) {
    await say(ctx, `⚠️ ${esc(errText(err))}`, backRows());
    return;
  }

  await showThinking(ctx);
  // Короткая квитанция: если шлюз ИИ или прокси подвиснет, ученик увидит,
  // что задание принято, а не пустой чат. После ответа квитанцию убираем.
  const receipt = await sendScreen(
    ctx.chatId,
    screenMarkdown({
      image: coverForScreen({ title: 'Училкин', icon: E.bot }),
      title: 'Училкин',
      icon: E.bot,
      body: '**Задание принято.** Ответ придёт сюда.',
    }),
  );
  const receiptId = Number(receipt?.message_id) || 0;
  try {
    const response = await call(ctx.tg, `/chats/${chat.id}/messages`, 'POST', {
      content: text,
      attachment_ids: attachmentIds,
      client_id: `tg-${ctx.tg.id}-${ctx.messageId || Date.now()}`,
    });
    const answer = String(response?.assistantMessage?.content || '');
    const model = String(response?.assistantMessage?.model || response?.model || '');
    await sendRich(ctx, answer, model, chat.id, chat.kind === 'kr');
    ctx.session.chatId = chat.id;
    ctx.session.state = '';
    ctx.session.data.pending = [];
    ctx.session.data.screen_id = 0;
    await saveSession(ctx.session);
  } catch (err) {
    const code = errCode(err);
    const message =
      code === 'IN_FLIGHT'
        ? 'Это задание уже решается — дождись ответа.'
        : errText(err);
    await paint(
      ctx,
      {
        title: 'Не получилось',
        icon: E.warn,
        body: esc(message),
        rows: chatRows(chat.id, chat.kind === 'kr'),
      },
      ctx.messageId,
    );
  } finally {
    if (receiptId) await deleteMessage(ctx.chatId, receiptId);
  }
}

/* ------------------------------ вложения ------------------------------ */

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

async function handleAttachment(ctx, message) {
  const chat = await ensureChat(ctx);
  const photo = (message.photo || []).slice().sort((a, b) => (b.file_size || 0) - (a.file_size || 0))[0];
  const document = message.document;

  let fileId = '';
  let name = 'Фото задания';
  let mime = 'image/jpeg';
  let kind = 'image';
  let size = 0;

  if (photo?.file_id) {
    fileId = photo.file_id;
    size = Number(photo.file_size) || 0;
  } else if (document?.file_id) {
    name = (document.file_name || 'документ').slice(0, 120);
    mime = document.mime_type || 'application/octet-stream';
    const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(name);
    const isImage = mime.startsWith('image/');
    if (!isPdf && !isImage) {
      await paint(ctx, {
        title: 'Формат не поддерживается',
        icon: E.warn,
        body: 'Поддерживаются фото и PDF до 20 МБ. Другие файлы можно загрузить в Mini App.',
        rows: backRows(),
      });
      return;
    }
    kind = isPdf ? 'pdf' : 'image';
    fileId = document.file_id;
    size = Number(document.file_size) || 0;
  }

  if (!fileId) {
    await say(ctx, 'Не удалось прочитать файл. Пришли фото или PDF ещё раз.');
    return;
  }
  // Шлюз ИИ не разбирает PDF-файл: модели либо игнорируют его, либо придумывают
  // ответ. В Mini App PDF превращается в страницы-картинки на клиенте, а в чате
  // бота честно просим фото страниц — так ответ не будет выдуманным.
  if (kind === 'pdf') {
    const rows = [];
    const app = appRow();
    if (app) rows.push(app);
    rows.push(...backRows());
    await paint(ctx, {
      title: 'PDF — страницами',
      icon: E.warn,
      body: 'Пришли страницы фотографиями — прочитаю условие и решу. Если файл большой, открой Mini App: там PDF сам разложится на страницы.',
      rows,
    });
    return;
  }
  if (size > 20 * 1024 * 1024) {
    await say(ctx, 'Файл больше 20 МБ — загрузи его через Mini App.');
    return;
  }
  if (size > MAX_IMAGE_BYTES) {
    await say(ctx, 'Фото слишком большое — сделай снимок ещё раз или отправь его файлом поменьше.');
    return;
  }

  let attachment;
  try {
    // file_id уже есть в Telegram: не скачиваем и не кодируем байты заново.
    const uploaded = await call(ctx.tg, '/materials/attachments/file', 'POST', [
      { file_id: fileId, name, mime, kind, size, chat_id: chat.id },
    ]);
    attachment = uploaded?.attachments?.[0];
  } catch (err) {
    await say(ctx, `⚠️ ${esc(errText(err))}`);
    return;
  }
  if (!attachment) {
    await say(ctx, 'Не удалось сохранить файл. Попробуй ещё раз.');
    return;
  }

  ctx.session.chatId = chat.id;
  const caption = String(message.caption || message.text || '').trim();
  if (caption) {
    ctx.session.state = '';
    await saveSession(ctx.session);
    await solve(ctx, caption, [attachment.id]);
    return;
  }

  const pending = new Set(ctx.session.data.pending || []);
  pending.add(attachment.id);
  ctx.session.data.pending = [...pending];
  await saveSession(ctx.session);
  await paint(ctx, {
    title: pending.size > 1 ? `Прикреплено файлов: ${pending.size}` : 'Файл прикреплён',
    icon: E.link,
    body: 'Напиши, что нужно сделать, или пришли ещё фото. Решу по вложению.',
    rows: backRows(),
  });
}

/* --------------------------- учебник документом --------------------------- */

async function handleTextbookDocument(ctx, document) {
  const name = (document.file_name || 'Учебник.pdf').slice(0, 200);
  if (!/\.pdf$/i.test(name) && document.mime_type !== 'application/pdf') return false;
  const size = Math.max(0, Number(document.file_size) || 0);
  // Бот шлёт книгу одной частью, а Telegram отдаёт файл боту только до 20 МБ.
  // Крупные книги принимает Mini App: он режет файл на части сам.
  if (size > MAX_BOOK_PART_BYTES) {
    const mb = Math.round(size / (1024 * 1024));
    const app = appRow();
    const rows = [];
    if (app) rows.push(app);
    rows.push([{ text: `${E.back} К учебникам`, cb: 'books' }]);
    await paint(ctx, {
      title: 'Книга больше 12 МБ',
      icon: E.warn,
      body: `«${esc(name)}» — ${mb} МБ.\n\nБот принимает учебник до 12 МБ. Открой Mini App: там файл делится на части, можно до 95 МБ.`,
      rows,
    });
    return true;
  }
  ctx.session.data.textbook_name = name;
  ctx.session.data.textbook_file_id = document.file_id;
  ctx.session.data.textbook_size = size;
  ctx.session.state = 'textbook_subject';
  await saveSession(ctx.session);
  await paint(ctx, {
    title: 'PDF получен',
    icon: E.doc,
    body: `«${esc(name)}»\n\nНапиши предмет учебника — например, «Алгебра» или «История».`,
    rows: backRows(),
  });
  return true;
}

async function addTextbook(ctx, subject) {
  const fileId = String(ctx.session.data.textbook_file_id || '');
  const name = String(ctx.session.data.textbook_name || 'Учебник.pdf');
  const size = Math.max(0, Number(ctx.session.data.textbook_size) || 0);
  if (!fileId) {
    ctx.session.state = '';
    await saveSession(ctx.session);
    await say(ctx, 'Файл потерялся. Пришли PDF заново.');
    return;
  }
  await paint(ctx, { title: 'Учебник', icon: E.book, body: 'Загружаю PDF и готовлю распознавание. Это может занять минуту.', rows: [] }, ctx.messageId);

  let prepared;
  try {
    prepared = await call(ctx.tg, '/materials/textbooks/prepare', 'POST', {
      name,
      subject,
      size,
      page_count: 0,
    });
  } catch (err) {
    await say(ctx, `⚠️ ${esc(errText(err))}`);
    return;
  }

  const book = prepared?.book;
  if (!book?.id) {
    await say(ctx, 'Не удалось создать учебник. Попробуй ещё раз.');
    return;
  }

  if (!prepared.existing) {
    try {
      // file_id уже есть: бот не скачивает и не кодирует PDF заново.
      await call(ctx.tg, `/materials/textbooks/${book.id}/part-file`, 'POST', {
        index: 0,
        file_id: fileId,
        size,
      });
      await call(ctx.tg, `/materials/textbooks/${book.id}/finish`, 'POST', { page_count: 0 });
    } catch (err) {
      await call(ctx.tg, `/materials/textbooks/${book.id}/fail`, 'POST', {
        reason: errText(err).slice(0, 160),
      }).catch(() => undefined);
      await say(ctx, `⚠️ ${esc(errText(err))}`);
      return;
    }
  }

  ctx.session.state = '';
  delete ctx.session.data.textbook_file_id;
  delete ctx.session.data.textbook_name;
  delete ctx.session.data.textbook_size;
  await saveSession(ctx.session);
  await paint(ctx, {
    title: prepared.existing ? 'Учебник уже добавлен' : 'Учебник добавлен',
    icon: E.book,
    body: prepared.existing
      ? `«${esc(book.name)}» уже был в списке — открываю его.`
      : `«${esc(book.name)}» · ${esc(subject)}\n\nОткрой книгу один раз в Mini App, чтобы страницы распознались. После этого ИИ сможет искать по ней и в чате.`,
    rows: [[{ text: `${E.book} К учебникам`, cb: 'books', style: 'primary' }]],
  });
}

/* ----------------------------- ввод текстом ----------------------------- */

async function handleStateText(ctx, text) {
  const state = ctx.session.state;
  if (!state) return false;

  if (state === 'custom_subject') {
    const subject = text.trim().slice(0, 80);
    if (!subject) return true;
    const mode = String(ctx.session.data.subject_mode || 'new');
    ctx.session.state = '';
    if (mode === 'default') {
      try {
        await call(ctx.tg, '/settings', 'PATCH', { default_subject: subject });
      } catch (err) {
        await say(ctx, `⚠️ ${esc(errText(err))}`);
        return true;
      }
      await saveSession(ctx.session);
      await showSettings(ctx);
      return true;
    }
    if (mode === 'chat' && ctx.session.chatId) {
      try {
        await call(ctx.tg, `/chats/${ctx.session.chatId}`, 'PATCH', { subject });
        ctx.session.data.subject = subject;
        await saveSession(ctx.session);
        await showChatTags(ctx, ctx.session.chatId, ctx.messageId);
        return true;
      } catch {
        /* чат пропал — создадим новый ниже */
      }
    }
    const chat = await createChat(ctx, subject);
    ctx.session.chatId = chat.id;
    ctx.session.data.subject = subject;
    await saveSession(ctx.session);
    await paint(ctx, {
      title: `Новый чат · ${subject}`,
      icon: E.brain,
      body: 'Пришли задание текстом, фото или PDF — решу по шагам.',
      rows: chatRows(chat.id),
    });
    return true;
  }

  if (state === 'chat_paragraphs') {
    const chatId = String(ctx.session.data.tag_chat || ctx.session.chatId || '');
    const raw = text.trim();
    const paragraphs = /^(нет|пусто|-|—)$/i.test(raw)
      ? []
      : raw
          .split(/[,;\n]+/)
          .map((part) => part.trim())
          .filter(Boolean)
          .slice(0, 60);
    ctx.session.state = '';
    delete ctx.session.data.tag_chat;
    if (!chatId) {
      await saveSession(ctx.session);
      await paint(ctx, {
        title: 'Чат не найден',
        icon: E.warn,
        body: 'Открой теги чата заново.',
        rows: backRows(),
      });
      return true;
    }
    try {
      await call(ctx.tg, `/chats/${chatId}`, 'PATCH', { paragraphs });
    } catch (err) {
      await saveSession(ctx.session);
      await paint(ctx, {
        title: 'Не получилось',
        icon: E.warn,
        body: esc(errText(err)),
        rows: backRows(),
      });
      return true;
    }
    ctx.session.chatId = chatId;
    await saveSession(ctx.session);
    await showChatTags(ctx, chatId, ctx.messageId);
    return true;
  }

  if (state === 'variant_number') {
    const number = Number(text.trim());
    const chatId = String(ctx.session.data.pub_chat || '');
    if (!Number.isInteger(number) || number < 1 || number > 999) {
      await say(ctx, 'Нужен номер варианта от 1 до 999.');
      return true;
    }
    try {
      const data = await call(ctx.tg, '/variants', 'POST', {
        chat_id: chatId,
        variant_number: number,
      });
      ctx.session.state = '';
      await saveSession(ctx.session);
      await paint(
        ctx,
        {
          title: `Вариант ${data?.variant?.variant_number || number} опубликован`,
          icon: E.ok,
          body: 'Теперь его видят одноклассники в разделе «Контрольные».',
          rows: chatRows(chatId, true),
        },
        ctx.messageId,
      );
    } catch (err) {
      ctx.session.state = '';
      await saveSession(ctx.session);
      await paint(
        ctx,
        {
          title: 'Не получилось',
          icon: E.warn,
          body: esc(errText(err)),
          rows: chatRows(chatId, true),
        },
        ctx.messageId,
      );
    }
    return true;
  }

  if (state === 'kr_due') {
    const raw = text.trim();
    if (raw && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      await say(ctx, 'Не понял дату. Напиши в формате ГГГГ-ММ-ДД, например 2026-12-05.');
      return true;
    }
    const subject = String(ctx.session.data.kr_subject || '');
    if (!subject) {
      ctx.session.state = '';
      await saveSession(ctx.session);
      await say(ctx, 'Предмет потерялся — начни заново.');
      return true;
    }
    try {
      const chat = await createChat(ctx, subject, 'kr');
      await call(ctx.tg, `/chats/${chat.id}`, 'PATCH', {
        system_prompt: KR_PROMPT,
        ...(raw ? { due_date: raw } : {}),
      });
      ctx.session.chatId = chat.id;
      ctx.session.state = '';
      await saveSession(ctx.session);
      await paint(ctx, {
        title: 'Контрольная создана',
        icon: E.test,
        body: `**Предмет:** ${esc(subject)}${raw ? `\n**Срок:** ${esc(raw)}` : ''}\n\nПришли задания или фото варианта — решения будут общими для класса.`,
        rows: chatRows(chat.id, true),
      });
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return true;
  }

  if (state === 'profile_name') {
    const name = text.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (name.length < 3) {
      await say(ctx, 'Напиши имя и фамилию через пробел.');
      return true;
    }
    await askGrade(ctx, name);
    return true;
  }

  if (state === 'profile_grade') {
    const grade = Number(text.trim());
    if (!Number.isInteger(grade) || grade < 1 || grade > 11) {
      await say(ctx, 'Нужен номер класса от 1 до 11.');
      return true;
    }
    await askLetter(ctx, grade);
    return true;
  }

  if (state === 'profile_letter' || state === 'profile_letter_custom') {
    const letter = text.trim().slice(0, 1);
    if (!/^[А-ЯЁA-Z]$/i.test(letter)) {
      await say(ctx, 'Нужна одна русская или латинская буква, например Б.');
      return true;
    }
    await finishProfile(ctx, letter);
    return true;
  }

  if (state === 'class_join') {
    const code = text.trim();
    if (!code) return true;
    try {
      await call(ctx.tg, '/learning/class', 'POST', { invite: code });
      ctx.session.state = '';
      await saveSession(ctx.session);
      await showClass(ctx);
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return true;
  }

  if (state === 'await_textbook_pdf') {
    await paint(ctx, {
      title: 'Нужен PDF',
      icon: E.doc,
      body: 'Прикрепи учебник файлом PDF — через скрепку или «Файл» в Telegram.',
      rows: [[{ text: `${E.back} К учебникам`, cb: 'books' }]],
    });
    return true;
  }

  if (state === 'textbook_subject') {
    const subject = text.trim().slice(0, 80);
    if (!subject) return true;
    await addTextbook(ctx, subject);
    return true;
  }

  return false;
}

/* -------------------------------- callback -------------------------------- */

async function handleCallback(ctx, data, messageId) {
  const value = String(data || 'menu');

  if (value === 'menu') return showMenu(ctx, messageId);
  if (value === 'help') return sendMenu(ctx, HELP, backRows(), messageId);
  if (value === 'new' || value === 'subj:new') return showSubjects(ctx, 'new', messageId);
  if (value === 'krnew') return showSubjects(ctx, 'kr', messageId);
  if (value === 'chats') return showChats(ctx, messageId);
  if (value === 'books') return showBooks(ctx, messageId);
  if (value === 'bookown') return showOwnBooks(ctx, messageId);
  if (value === 'catalog') return showCatalogGrades(ctx, messageId);
  if (value.startsWith('catg:')) return showCatalogSubjects(ctx, Number(value.slice(5)) || 0, messageId);
  if (value.startsWith('cats:')) return showCatalogBooks(ctx, Number(value.slice(5)) || 0, messageId);
  if (value.startsWith('catb:')) return showCatalogBook(ctx, Number(value.slice(5)) || 0);
  if (value.startsWith('catpick:')) return toggleCatalogBook(ctx, Number(value.slice(8)) || 0);
  if (value.startsWith('catunpick:')) {
    try {
      await call(ctx.tg, `/catalog/${value.slice(10)}/select`, 'POST', { selected: false });
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`, backRows());
      return;
    }
    return showBooks(ctx, messageId);
  }
  if (value.startsWith('catback:')) {
    return showCatalogBooks(ctx, Number(ctx.session.data.cat_subject_index) || 0, messageId);
  }
  if (value === 'lessons') return showLessons(ctx, messageId);
  if (value === 'krs') return showKrs(ctx, messageId);
  if (value === 'class') return showClass(ctx, messageId);
  if (value === 'settings') return showSettings(ctx, messageId);
  if (value === 'profile') return showProfilePrompt(ctx);
  if (value === 'default_subject') return showSubjects(ctx, 'default', messageId);

  if (value === 'bookadd') {
    ctx.session.state = 'await_textbook_pdf';
    ctx.session.data.textbook_name = '';
    await saveSession(ctx.session);
    await say(
      ctx,
      '📄 Пришли PDF учебника документом — до 12 МБ. Книга больше? Открой Mini App: там загрузка идёт частями, до 95 МБ.',
      backRows(),
    );
    return;
  }

  if (value === 'theme') {
    let prefs = null;
    try {
      prefs = (await call(ctx.tg, '/settings'))?.settings;
    } catch {
      prefs = null;
    }
    const next = prefs?.theme === 'dark' ? 'light' : 'dark';
    try {
      await call(ctx.tg, '/settings', 'PATCH', { theme: next });
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return showSettings(ctx, messageId);
  }

  if (value === 'notify') {
    let prefs = null;
    try {
      prefs = (await call(ctx.tg, '/settings'))?.settings;
    } catch {
      prefs = null;
    }
    try {
      await call(ctx.tg, '/settings', 'PATCH', { notifications: !prefs?.notifications });
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return showSettings(ctx, messageId);
  }

  if (value === 'krdue_skip') {
    const subject = String(ctx.session.data.kr_subject || '');
    if (!subject) return showKrs(ctx, messageId);
    try {
      const chat = await createChat(ctx, subject, 'kr');
      await call(ctx.tg, `/chats/${chat.id}`, 'PATCH', { system_prompt: KR_PROMPT });
      ctx.session.chatId = chat.id;
      ctx.session.state = '';
      await saveSession(ctx.session);
      await paint(ctx, {
        title: 'Контрольная создана',
        icon: E.test,
        body: `**Предмет:** ${esc(subject)}\n\nПришли задания или фото варианта — решения будут общими для класса.`,
        rows: chatRows(chat.id, true),
      });
    } catch (err) {
      await paint(ctx, {
        title: 'Не получилось',
        icon: E.warn,
        body: esc(errText(err)),
        rows: backRows(),
      });
    }
    return;
  }

  if (value === 'cls_create') {
    try {
      const created = await call(ctx.tg, '/learning/class', 'POST', {});
      await paint(
        ctx,
        {
          title: 'Класс создан',
          icon: E.ok,
          body: `Код приглашения:\n\n<code>${esc(created?.invite || '—')}</code>\n\nПередай его одноклассникам — они введут код в разделе «Класс».`,
          rows: [
            [{ text: `${E.people} Открыть класс`, cb: 'class', style: 'primary' }],
            [{ text: `${E.back} Меню`, cb: 'menu' }],
          ],
        },
        ctx.messageId,
      );
    } catch (err) {
      await paint(
        ctx,
        { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
        ctx.messageId,
      );
    }
    return;
  }

  if (value === 'cls_join') {
    ctx.session.state = 'class_join';
    await saveSession(ctx.session);
    await paint(
      ctx,
      {
        title: 'Вход в класс',
        icon: E.key,
        body: 'Пришли код приглашения, который дал создатель класса.',
        rows: backRows(),
      },
      messageId,
    );
    return;
  }

  if (value === 'cls_invite' || value === 'cls_newcode') {
    try {
      const result =
        value === 'cls_newcode'
          ? await call(ctx.tg, '/learning/class/invite', 'POST', {})
          : await call(ctx.tg, '/learning/class/invite');
      await paint(
        ctx,
        {
          title: value === 'cls_newcode' ? 'Новый код приглашения' : 'Код приглашения',
          icon: E.key,
          body: `<code>${esc(result?.invite || '—')}</code>\n\nПередай код одноклассникам — они введут его в разделе «Класс».`,
          rows: [
            ...(value === 'cls_newcode'
              ? [[{ text: `${E.refresh} Ещё один код`, cb: 'cls_newcode' }]]
              : []),
            [{ text: `${E.people} Класс`, cb: 'class', style: 'primary' }],
            [{ text: `${E.back} Меню`, cb: 'menu' }],
          ],
        },
        messageId,
      );
    } catch (err) {
      await paint(
        ctx,
        { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
        messageId,
      );
    }
    return;
  }

  if (value === 'cls_leave') {
    try {
      await call(ctx.tg, '/learning/class', 'DELETE');
      await paint(
        ctx,
        {
          title: 'Ты вышел из класса',
          icon: E.door,
          body: 'Личные чаты и учебники остались на месте.',
          rows: [
            [{ text: `${E.people} Класс`, cb: 'class', style: 'primary' }],
            [{ text: `${E.back} Меню`, cb: 'menu' }],
          ],
        },
        messageId,
      );
    } catch (err) {
      await paint(
        ctx,
        { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
        messageId,
      );
    }
    return;
  }

  if (value.startsWith('grade:')) {
    return askLetter(ctx, Number(value.slice(6)) || 1);
  }

  if (value.startsWith('letter:')) {
    const letter = value.slice(7);
    if (letter === 'custom') {
      ctx.session.state = 'profile_letter_custom';
      await saveSession(ctx.session);
      await paint(ctx, {
        title: 'Буква класса',
        icon: E.edit,
        body: 'Напиши одну букву — например, Б.',
        rows: [[{ text: `${E.back} Назад`, cb: 'profile' }]],
      });
      return;
    }
    return finishProfile(ctx, letter);
  }

  if (value === 'subjsave') {
    const pick = ctx.session.data.pick || {};
    const mode = String(pick.mode || 'new');
    const index = Number(pick.index ?? -1);
    const subjects = ctx.session.data.subjects || [];
    const subject = index >= 0 ? subjects[index] : undefined;
    if (!subject) {
      return showSubjects(
        ctx,
        mode,
        messageId,
        'Сначала нажми на предмет — он подсветится синим, потом «Сохранить».',
      );
    }
    return applySubject(ctx, mode, subject, messageId);
  }

  if (value.startsWith('subj:')) {
    const [, mode, indexRaw] = value.split(':');
    const index = Number(indexRaw);

    if (index < 0) {
      ctx.session.state = 'custom_subject';
      ctx.session.data.subject_mode = mode;
      ctx.session.data.pick = null;
      await saveSession(ctx.session);
      await paint(
        ctx,
        {
          title: 'Свой предмет',
          icon: E.edit,
          body: 'Напиши название — например, «Геометрия» или «ОБЖ».',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }

    const subjects = ctx.session.data.subjects || [];
    if (!subjects[index]) {
      await paint(
        ctx,
        {
          title: 'Список устарел',
          icon: E.refresh,
          body: 'Открой выбор предмета заново.',
          rows: [[{ text: `${E.brain} К предметам`, cb: 'new', style: 'primary' }]],
        },
        messageId,
      );
      return;
    }

    // Только подсвечиваем выбор — применяем по кнопке «Сохранить».
    ctx.session.data.pick = { mode, index };
    await saveSession(ctx.session);
    return showSubjects(ctx, mode, messageId);
  }

  if (value.startsWith('chat:')) return openChat(ctx, value.slice(5));

  if (value.startsWith('chatmenu:')) {
    return showChatTags(ctx, value.slice(9), messageId);
  }

  if (value.startsWith('tagsubj:')) {
    ctx.session.chatId = value.slice(8);
    await saveSession(ctx.session);
    return showSubjects(ctx, 'chat', messageId);
  }

  if (value.startsWith('tagpara:')) {
    const id = value.slice(8);
    ctx.session.state = 'chat_paragraphs';
    ctx.session.data.tag_chat = id;
    await saveSession(ctx.session);
    await paint(
      ctx,
      {
        title: 'Параграфы чата',
        icon: E.edit,
        body: 'Напиши номера параграфов через запятую — например: §12, §13. Чтобы очистить теги, отправь «нет».',
        rows: [
          [
            { text: `${E.back} Назад`, cb: `chatmenu:${id}` },
            { text: `${E.back} На главную`, cb: 'menu' },
          ],
        ],
      },
      messageId,
    );
    return;
  }

  if (value.startsWith('pubvar:')) {
    const chatId = value.slice(7);
    try {
      const data = await call(ctx.tg, `/chats/${chatId}`);
      if (data?.chat?.kind !== 'kr') {
        await paint(
          ctx,
          {
            title: 'Это не контрольная',
            icon: E.warn,
            body: 'Публиковать варианты можно только в контрольной.',
            rows: backRows(),
          },
          messageId,
        );
        return;
      }
      ctx.session.state = 'variant_number';
      ctx.session.data.pub_chat = chatId;
      await saveSession(ctx.session);
      await paint(
        ctx,
        {
          title: 'Публикация варианта',
          icon: E.target,
          body: 'Напиши номер варианта от 1 до 999 — под ним появится последний ответ. Его увидят одноклассники.',
          rows: backRows(),
        },
        messageId,
      );
    } catch {
      await paint(
        ctx,
        {
          title: 'Контрольная не найдена',
          icon: E.warn,
          body: 'Возможно, она удалена.',
          rows: backRows(),
        },
        messageId,
      );
    }
    return;
  }

  if (value.startsWith('vars:')) {
    const chatId = value.slice(5);
    let chat;
    try {
      chat = (await call(ctx.tg, `/chats/${chatId}`))?.chat;
    } catch {
      chat = null;
    }
    if (!chat) {
      await paint(
        ctx,
        {
          title: 'Контрольная не найдена',
          icon: E.warn,
          body: 'Возможно, она удалена.',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }
    try {
      const data = await call(
        ctx.tg,
        `/variants?subject=${encodeURIComponent(chat.subject || '')}`,
      );
      const variants = data?.variants || [];
      ctx.session.data.vars_chat = chat.id;
      if (!variants.length) {
        await paint(
          ctx,
          {
            title: `Варианты · ${chat.subject || 'без предмета'}`,
            icon: E.folder,
            body: 'Опубликованных вариантов по этому предмету пока нет.',
            rows: [
              [{ text: `${E.back} К контрольной`, cb: `chat:${chat.id}`, style: 'primary' }],
            ],
          },
          messageId,
        );
        return;
      }
      const rows = variants
        .slice(0, 30)
        .map((variant) => [
          { text: `Вариант ${variant.variant_number}`, cb: `var:${variant.id}`, style: 'primary' },
        ]);
      rows.push([{ text: `${E.back} К контрольной`, cb: `chat:${chat.id}` }]);
      await paint(
        ctx,
        {
          title: `Варианты · ${chat.subject || 'без предмета'}`,
          icon: E.folder,
          body: `Опубликовано: **${variants.length}**. Открой нужный — покажу готовое решение.`,
          rows,
        },
        messageId,
      );
    } catch (err) {
      await paint(
        ctx,
        { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
        messageId,
      );
    }
    return;
  }

  if (value.startsWith('var:')) {
    try {
      const variant = (await call(ctx.tg, `/variants/${value.slice(4)}`))?.variant;
      if (!variant) throw new Error('Вариант не найден');
      const back = String(ctx.session.data.vars_chat || '');
      await paint(ctx, {
        title: `Вариант ${variant.variant_number}`,
        icon: E.folder,
        body: `**${esc(variant.subject || 'Без предмета')}**\n\n${variant.answer_text || 'Ответ пока не заполнен.'}`,
        rows: [
          ...(back
            ? [[{ text: `${E.back} Все варианты`, cb: `vars:${back}` }]]
            : []),
          [{ text: `${E.back} Меню`, cb: 'menu' }],
        ],
      });
    } catch (err) {
      await paint(
        ctx,
        { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
        messageId,
      );
    }
    return;
  }

  if (value.startsWith('lessonask:')) {
    const id = value.slice(10);
    let lesson;
    try {
      lesson = (await call(ctx.tg, `/lessons/${id}`))?.lesson;
    } catch {
      lesson = null;
    }
    if (!lesson) {
      await paint(
        ctx,
        {
          title: 'Урок не найден',
          icon: E.warn,
          body: 'Возможно, он удалён.',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }
    try {
      const chat = await createChat(ctx, lesson.subject || '');
      if (lesson.paragraph) {
        await call(ctx.tg, `/chats/${chat.id}`, 'PATCH', {
          paragraphs: String(lesson.paragraph)
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean),
        });
      }
      ctx.session.chatId = chat.id;
      ctx.session.data.subject = lesson.subject || '';
      ctx.session.state = '';
      await saveSession(ctx.session);
      await paint(ctx, {
        title: lesson.subject ? `Чат по уроку · ${lesson.subject}` : 'Чат по уроку',
        icon: E.lesson,
        body: 'Спроси, что непонятно, или пришли задание — разберу по шагам.',
        rows: chatRows(chat.id),
      });
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return;
  }

  if (value.startsWith('bookask:')) {
    const id = value.slice(8);
    let book;
    try {
      book = (await call(ctx.tg, `/materials/textbooks/${id}`))?.book;
    } catch {
      book = null;
    }
    if (!book) {
      await paint(
        ctx,
        {
          title: 'Учебник не найден',
          icon: E.warn,
          body: 'Возможно, он удалён.',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }
    try {
      const chat = await createChat(ctx, book.subject || '');
      ctx.session.chatId = chat.id;
      ctx.session.data.subject = book.subject || '';
      ctx.session.state = '';
      await saveSession(ctx.session);
      await paint(ctx, {
        title: `Чат по предмету · ${book.subject || 'без предмета'}`,
        icon: E.book,
        body: 'Пришли номер задания, страницу или фото — найду нужное в учебнике.',
        rows: chatRows(chat.id),
      });
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return;
  }

  if (value.startsWith('lesson:')) return showLesson(ctx, value.slice(7));
  if (value.startsWith('book:')) return showBook(ctx, value.slice(5));

  if (value.startsWith('rescan:')) {
    const id = value.slice(7);
    try {
      await call(ctx.tg, `/materials/textbooks/${id}/rescan`, 'POST', {});
    } catch (err) {
      await paint(
        ctx,
        { title: 'Не получилось', icon: E.warn, body: esc(errText(err)), rows: backRows() },
        ctx.messageId,
      );
      return;
    }
    return showBook(ctx, id);
  }

  if (value.startsWith('bookdel:')) {
    const id = value.slice(8);
    let book;
    try {
      book = (await call(ctx.tg, `/materials/textbooks/${id}`))?.book;
    } catch {
      book = null;
    }
    if (!book) {
      await paint(
        ctx,
        {
          title: 'Учебник не найден',
          icon: E.warn,
          body: 'Возможно, он удалён.',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }
    const own = book.user_id === String(ctx.tg.id);
    if (!own) {
      await paint(
        ctx,
        {
          title: 'Не твой учебник',
          icon: E.lock,
          body: 'Удалять можно только свои учебники.',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }
    await paint(
      ctx,
      {
        title: 'Удалить учебник?',
        icon: E.trash,
        body: `«${esc(book.name)}»\n\nСтраницы и указатель тоже удалятся. Это необратимо.`,
        rows: [
          [
            { text: `${E.trash} Да, удалить`, cb: `bookdelok:${id}`, style: 'danger' },
            { text: 'Отмена', cb: `book:${id}`, style: 'primary' },
          ],
        ],
      },
      messageId,
    );
    return;
  }

  if (value.startsWith('bookdelok:')) {
    const id = value.slice(10);
    try {
      await call(ctx.tg, `/materials/textbooks/${id}`, 'DELETE');
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return showBooks(ctx);
  }

  if (value.startsWith('del:')) {
    const id = value.slice(4);
    let chat;
    try {
      chat = (await call(ctx.tg, `/chats/${id}`))?.chat;
    } catch {
      chat = null;
    }
    if (!chat) {
      await paint(
        ctx,
        {
          title: 'Чат не найден',
          icon: E.warn,
          body: 'Возможно, он уже удалён.',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }
    if (chat.user_id !== String(ctx.tg.id)) {
      await paint(
        ctx,
        {
          title: 'Не твой чат',
          icon: E.lock,
          body: 'Удалить можно только свой чат.',
          rows: backRows(),
        },
        messageId,
      );
      return;
    }
    await paint(
      ctx,
      {
        title: 'Удалить чат?',
        icon: E.trash,
        body: `«${esc(chat.subject || 'без предмета')}» со всеми сообщениями. Это необратимо.`,
        rows: [
          [
            { text: `${E.trash} Да, удалить`, cb: `delok:${id}`, style: 'danger' },
            { text: 'Отмена', cb: 'chats', style: 'primary' },
          ],
        ],
      },
      messageId,
    );
    return;
  }

  if (value.startsWith('delok:')) {
    const id = value.slice(6);
    try {
      await call(ctx.tg, `/chats/${id}`, 'DELETE');
      if (ctx.session.chatId === id) {
        ctx.session.chatId = null;
        await saveSession(ctx.session);
      }
    } catch (err) {
      await say(ctx, `⚠️ ${esc(errText(err))}`);
    }
    return showChats(ctx);
  }

  return showMenu(ctx, messageId);
}

/* ------------------------------ точки входа ------------------------------ */

async function ensureMenuButton() {
  if (!APP_URL) return;
  await sendApi('setChatMenuButton', {
    menu_button: { type: 'web_app', text: 'Училкин', web_app: { url: APP_URL } },
  });
}

async function ensureCommands() {
  await sendApi('setMyCommands', {
    commands: [
      { command: 'new', description: 'Новый чат' },
      { command: 'chats', description: 'Мои чаты' },
      { command: 'books', description: 'Учебники' },
      { command: 'catalog', description: 'Каталог учебников' },
      { command: 'lessons', description: 'Уроки' },
      { command: 'krs', description: 'Контрольные' },
      { command: 'class', description: 'Класс и профиль' },
      { command: 'settings', description: 'Настройки' },
      { command: 'app', description: 'Открыть Mini App' },
      { command: 'help', description: 'Помощь' },
    ],
  });
}

export async function handleMessage(message) {
  const from = message?.from;
  if (!from || from.is_bot) return;
  if (message.chat?.type && message.chat.type !== 'private') return;

  const session = await loadSession(from.id);
  const ctx = {
    tg: from,
    chatId: message.chat.id,
    session,
    messageId: message.message_id,
  };

  try {
    const text = String(message.text || '').trim();

    // Учебник документом — отдельный сценарий, чтобы PDF не ушёл в решатель задач.
    if (message.document && session.state === 'await_textbook_pdf') {
      if (await handleTextbookDocument(ctx, message.document)) return;
    }

    if (message.photo?.length || message.document) {
      await handleAttachment(ctx, message);
      return;
    }

    if (!text) return;

    if (text.startsWith('/')) {
      const command = text.split(/\s+/)[0].slice(1).split('@')[0].toLowerCase();
      session.state = '';
      await saveSession(session);

      if (command === 'start') {
        await ensureMenuButton();
        await ensureCommands();
        try {
          await call(from, '/me');
        } catch {
          /* аккаунт создастся на первом действии */
        }
        await showMenu(ctx);
        return;
      }
      if (command === 'new') return showSubjects(ctx, 'new');
      if (command === 'chats') return showChats(ctx);
      if (command === 'books') return showBooks(ctx);
      if (command === 'catalog') return showCatalogGrades(ctx);
      if (command === 'lessons') return showLessons(ctx);
      if (command === 'krs') return showKrs(ctx);
      if (command === 'class') return showClass(ctx);
      if (command === 'settings') return showSettings(ctx);
      if (command === 'app') {
        if (APP_URL) {
          await paint(
            ctx,
            {
              title: 'Mini App',
              icon: E.rocket,
              body: 'Тот же аккаунт и та же история, только с экраном. Открыть можно в любой момент — чаты, учебники, уроки и контрольные синхронизированы.',
              rows: [
                [{ text: `${E.rocket} Открыть Училкин`, app: APP_URL, style: 'success' }],
                [{ text: `${E.back} Меню`, cb: 'menu' }],
              ],
            },
            ctx.messageId,
          );
        } else {
          await paint(
            ctx,
            {
              title: 'Mini App',
              icon: E.warn,
              body: 'Ссылка на приложение не настроена на сервере. Все функции доступны здесь, в чате.',
              rows: backRows(),
            },
            ctx.messageId,
          );
        }
        return;
      }
      if (command === 'help') {
        return sendMenu(ctx, HELP, backRows());
      }
      return showMenu(ctx);
    }

    if (await handleStateText(ctx, text)) return;

    // Понимаем простые слова без команд: «меню», «назад», «помощь».
    const intent = text.toLowerCase().replace(/[.!?]+$/, '').trim();
    if (['меню', 'menu', 'назад', 'домой', 'главное меню'].includes(intent)) {
      await showMenu(ctx);
      return;
    }
    if (['помощь', 'help', 'справка', 'что ты умеешь'].includes(intent)) {
      await sendMenu(ctx, HELP, backRows(), ctx.messageId);
      return;
    }

    const pending = [...(session.data.pending || [])];
    session.data.pending = [];
    await saveSession(session);
    await solve(ctx, text, pending);
  } catch (err) {
    console.error('[bot] message failed:', String(err?.message || err).slice(0, 300));
  }
}

export async function handleCallbackQuery(query) {
  const from = query?.from;
  if (!from || from.is_bot) return;

  const session = await loadSession(from.id);
  const chatId = query?.message?.chat?.id;
  const ctx = {
    tg: from,
    chatId,
    session,
    messageId: query?.message?.message_id,
  };

  await sendApi('answerCallbackQuery', { callback_query_id: query.id });

  try {
    if (!chatId) return;
    await handleCallback(ctx, String(query.data || 'menu'), query.message?.message_id);
  } catch (err) {
    console.error('[bot] callback failed:', String(err?.message || err).slice(0, 300));
  }
}

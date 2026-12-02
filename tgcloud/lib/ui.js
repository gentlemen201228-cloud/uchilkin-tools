/* lib/ui.js — современные экраны бота на Rich Messages (Telegram Bot API).

   Используем возможности, которые даёт sendRichMessage:
   • заголовки, списки, таблицы, цитаты, <details>, спойлеры;
   • кнопки прямо в тексте (<tg-button-row>) с цветами
     primary (синий), success (зелёный), danger (красный), link;
   • премиум-эмодзи <tg-emoji emoji-id="…">.

   Здесь только транспорт: собрать разметку экрана, отправить, отредактировать,
   удалить. Тексты и логика разделов — в lib/bot.js. */

import { api } from 'sdk';
import { tgEmoji, upgradeEmojis } from './stickers.js';
import { escHtml, mdBold, normalizeHeadings, unwrapCodeFence, unwrapTableFences } from './markdown.js';
import { prepareAnswer, sendFigurePhotos } from './figures.js';
import { BRAND_URL } from './config.js';

/** Премиум-эмодзи для экранов. Второй аргумент — обычный эмодзи-фолбэк. */
export const E = {
  bot: tgEmoji('5875465628285931233', '✈️'),
  brain: tgEmoji('5960672896060756972', '✨'),
  ok: tgEmoji('5825794181183836432', '✔️'),
  cross: tgEmoji('5886752540346814809', '✖️'),
  warn: tgEmoji('5879813604068298387', '❗️'),
  question: tgEmoji('5873121512445187130', '❓️'),
  info: tgEmoji('5879785854284599288', 'ℹ️'),
  book: tgEmoji('5886330010054168711', '📋'),
  edit: tgEmoji('5839380580080293813', '✏️'),
  lesson: tgEmoji('5893118553757847612', '💡'),
  test: tgEmoji('5879770735999717115', '🎯'),
  people: tgEmoji('5877530150345641603', '👥'),
  gear: tgEmoji('5877260593903177342', '⚙️'),
  chat: tgEmoji('5886440807325504167', '💬'),
  back: tgEmoji('5875082500023258804', '↩️'),
  home: tgEmoji('5886330010054168711', '📋'),
  trash: tgEmoji('5886506997066502636', '🗑️'),
  key: tgEmoji('5875033614705495771', '🔑'),
  refresh: tgEmoji('5877410604225924969', '🔁'),
  clock: tgEmoji('5778202206922608769', '🕐'),
  link: tgEmoji('5967432491684860012', '🔗'),
  star: tgEmoji('5958376256788502078', '⭐'),
  rocket: tgEmoji('5875465628285931233', '✈️'),
  target: tgEmoji('5879770735999717115', '🎯'),
  folder: tgEmoji('5886330010054168711', '📋'),
  doc: tgEmoji('5886330010054168711', '📋'),
  lock: tgEmoji('5967432796627538166', '🔒'),
  plus: tgEmoji('5960672896060756972', '✨'),
  door: tgEmoji('5875082500023258804', '↩️'),
  down: tgEmoji('5879883461711367869', '⬇️'),
  up: tgEmoji('5931250188239770853', '⬆️'),
  left: tgEmoji('5877629862306385808', '⬅️'),
  copy: tgEmoji('5886330010054168711', '📋'),
};

export { escHtml as esc };

/* ------------------------------- кнопки ------------------------------- */

const TG_EMOJI_RE = /<tg-emoji\b[^>]*>([\s\S]*?)<\/tg-emoji>/i;

/** Подпись без rich-разметки — для обычной inline-клавиатуры. */
function plainLabel(text) {
  return String(text)
    .replace(TG_EMOJI_RE, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Подпись без премиум-тега: саму иконку нарисует icon_custom_emoji_id. */
function labelAfterIcon(text) {
  return String(text)
    .replace(TG_EMOJI_RE, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** ID кастомного эмодзи из подписи — для icon_custom_emoji_id. */
function iconId(text) {
  const m = String(text).match(/<tg-emoji\b[^>]*emoji-id="(\d+)"/i);
  return m ? m[1] : null;
}

function attr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buttonText(b) {
  return upgradeEmojis(String(b.text ?? ''));
}

/** Кнопка внутри текста: <tg-button type="…">подпись</tg-button>. */
function richButton(b) {
  const label = buttonText(b);
  const style = b.style ? ` style="${attr(b.style)}"` : '';
  if (b.url) return `<tg-button type="url"${style} url="${attr(b.url)}">${label}</tg-button>`;
  if (b.app) return `<tg-button type="web_app"${style} url="${attr(b.app)}">${label}</tg-button>`;
  if (b.cb != null) {
    return `<tg-button type="callback_data"${style} data="${attr(b.cb)}">${label}</tg-button>`;
  }
  // copy_text в rich-тексте Telegram пока не поддерживает — такой кнопки не ставим.
  return `<tg-button type="disabled"${style}>${label}</tg-button>`;
}

/** Обычная inline-кнопка: цвета и премиум-иконки поддерживает и она. */
function plainButton(b) {
  const raw = buttonText(b);
  const rest = labelAfterIcon(raw);
  // Если после премиум-иконки остался текст — иконку рисует Telegram,
  // иначе получилось бы «иконка + тот же эмодзи текстом».
  const out = { text: rest || plainLabel(raw) };
  const icon = rest ? iconId(raw) : null;
  if (icon) out.icon_custom_emoji_id = icon;
  if (b.url) out.url = b.url;
  else if (b.app) out.web_app = { url: b.app };
  else if (b.copy) out.copy_text = { text: String(b.copy) };
  else if (b.cb != null) out.callback_data = String(b.cb);
  if (b.style && b.style !== 'link') out.style = b.style;
  return out;
}

function rowsToRich(rows) {
  return (rows || [])
    .filter((row) => Array.isArray(row) && row.length)
    .map((row) => `<tg-button-row>${row.map(richButton).join('')}</tg-button-row>`)
    .join('\n');
}

function rowsToPlain(rows) {
  const list = (rows || []).filter((row) => Array.isArray(row) && row.length);
  if (!list.length) return null;
  return { inline_keyboard: list.map((row) => row.map(plainButton)) };
}

/* ------------------------------- разметка ------------------------------- */

/** Обложки разделов: брендовые PNG из Mini App. */
/** Версия обложек — сбрасывает кэш Telegram после перерисовки. */
const BRAND_V = '?v=4';

export const COVER_URLS = BRAND_URL
  ? {
      menu: `${BRAND_URL}menu.png${BRAND_V}`,
      new: `${BRAND_URL}new.png${BRAND_V}`,
      chats: `${BRAND_URL}chats.png${BRAND_V}`,
      books: `${BRAND_URL}books.png${BRAND_V}`,
      lessons: `${BRAND_URL}lessons.png${BRAND_V}`,
      krs: `${BRAND_URL}krs.png${BRAND_V}`,
      class: `${BRAND_URL}class.png${BRAND_V}`,
      settings: `${BRAND_URL}settings.png${BRAND_V}`,
      help: `${BRAND_URL}help.png${BRAND_V}`,
      profile: `${BRAND_URL}profile.png${BRAND_V}`,
      answer: `${BRAND_URL}answer.png${BRAND_V}`,
      error: `${BRAND_URL}error.png${BRAND_V}`,
    }
  : {};

/**
 * Обложка по заголовку и иконке экрана. Порядок проверок важен:
 * «Контрольные класса» должны получить обложку контрольных, а не класса.
 */
export function coverForScreen({ title = '', icon = '' } = {}) {
  if (!BRAND_URL) return null;
  const t = String(title || '').toLowerCase();

  if (/не получилось|не найден|не найдена|ошибка|устарел|слишком большой|не поддерживается|это не контрольная/.test(t)) {
    return COVER_URLS.error;
  }
  if (/контрольн|вариант|публикация/.test(t)) return COVER_URLS.krs;
  if (/настройки/.test(t)) return COVER_URLS.settings;
  if (/помощь/.test(t)) return COVER_URLS.help;
  if (/профиль|буква класса|готово/.test(t)) return COVER_URLS.profile;
  if (/урок/.test(t)) return COVER_URLS.lessons;
  if (/учебник|pdf/.test(t)) return COVER_URLS.books;
  if (/класс/.test(t)) return COVER_URLS.class;
  if (/мои чаты|теги чата|параграфы чата|предмет этого чата|^чат /.test(t)) {
    return COVER_URLS.chats;
  }
  if (/новый чат|новое задание|чат по предмету|файл прикреплён|прикреплено файлов/.test(t)) {
    return COVER_URLS.new;
  }
  if (/училкин/.test(t)) return COVER_URLS.menu;

  // Заголовок может быть названием книги или урока — тогда решает иконка.
  const id = (String(icon || '').match(/emoji-id="(\d+)"/) || [])[1];
  const byIcon = {
    '5879813604068298387': 'error',
    '5893118553757847612': 'lessons',
    '5879770735999717115': 'krs',
    '5877530150345641603': 'class',
    '5877260593903177342': 'settings',
    '5886330010054168711': 'books',
    '5886440807325504167': 'chats',
    '5960672896060756972': 'new',
    '5873121512445187130': 'help',
    '5839380580080293813': 'settings',
    '5875465628285931233': 'menu',
  }[id];
  return byIcon ? COVER_URLS[byIcon] : COVER_URLS.menu;
}

/**
 * Экран: заголовок с премиум-иконкой, тело и цветные кнопки.
 * @param {{title?: string, icon?: string, body?: string, rows?: Array, image?: string}} screen
 */
export function screenMarkdown({ title, icon, body, rows, image }) {
  const parts = [];
  if (image) parts.push(`![](${image})`);
  if (title) parts.push(`## ${icon ? `${icon} ` : ''}${title}`);
  if (body) {
    const text = upgradeEmojis(mdBold(String(body).trim()));
    if (text) parts.push(text);
  }
  if (rows?.length) parts.push(rowsToRich(rows));
  return parts.filter(Boolean).join('\n\n');
}

/** Готовый markdown ответа ИИ (кнопки добавляет sendAnswer). */
export function answerMarkdown(answer, model, { note = '', image } = {}) {
  const raw = unwrapTableFences(unwrapCodeFence(String(answer || '').trim()));
  const clean = raw || 'Не удалось получить текст ответа.';
  const body = upgradeEmojis(normalizeHeadings(mdBold(clean)));
  const head = `## ${E.bot} Училкин${model ? ` · \`${String(model).replace(/`/g, '')}\`` : ''}`;
  const cover = image ? `![](${image})\n\n` : '';
  return `${cover}${head}\n\n${body}${note ? `\n\n${note}` : ''}`;
}

/** Markdown → простой HTML для запасного пути (если rich-сообщения недоступны). */
export function plainText(markdown) {
  return String(markdown)
    .replace(/^!\[[^\]]*\]\([^)]*\)\s*$/gm, '')
    .replace(/<tg-button-row>[\s\S]*?<\/tg-button-row>\s*/gi, '')
    .replace(TG_EMOJI_RE, '$1')
    .replace(/^#{1,6}\s+(.*)$/gm, '<b>$1</b>')
    .replace(/<\/?(?:tg-emoji|details|summary|table|tr|td|th|h[1-6])\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitText(text, limit = 30_000) {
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

/* ------------------------------- отправка ------------------------------- */

async function sendPlain(chatId, markdown, rows) {
  const kb = rowsToPlain(rows);
  const text = plainText(markdown);
  const chunks = splitText(text, 3800);
  let last = null;
  for (let i = 0; i < chunks.length; i += 1) {
    const isLast = i === chunks.length - 1;
    const base = {
      chat_id: chatId,
      text: chunks[i],
      disable_web_page_preview: true,
      ...(isLast && kb ? { reply_markup: kb } : {}),
    };
    try {
      last = await api.sendMessage({ ...base, parse_mode: 'HTML' });
    } catch (err) {
      console.warn('[ui] sendMessage HTML:', short(err));
      try {
        // Текст от ИИ может содержать «<» или битую разметку — шлём как есть.
        last = await api.sendMessage({
          ...base,
          text: chunks[i].replace(/<[^>]+>/g, ''),
        });
      } catch (err2) {
        console.warn('[ui] sendMessage plain:', short(err2));
        return last;
      }
    }
  }
  return last;
}

function short(err) {
  return String(err?.description || err?.message || err).slice(0, 200);
}

/** Отправить rich-экран. Возвращает Message или null. */
export async function sendScreen(chatId, markdown, rows, extra = {}) {
  try {
    return await api.sendRichMessage({
      chat_id: chatId,
      rich_message: { markdown },
      ...extra,
    });
  } catch (err) {
    console.warn('[ui] sendRichMessage:', short(err));
    return sendPlain(chatId, markdown, rows);
  }
}

/**
 * Отредактировать экран на месте.
 * @returns {object|true|null} результат Telegram, true при «не изменилось», null — не вышло.
 */
export async function editScreen(chatId, messageId, markdown, rows, extra = {}) {
  try {
    return await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      rich_message: { markdown },
      ...extra,
    });
  } catch (err) {
    const text = short(err);
    if (/message is not modified/i.test(text)) return true;
    console.warn('[ui] edit rich:', text);
  }
  try {
    const kb = rowsToPlain(rows);
    const result = await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: plainText(markdown),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(kb ? { reply_markup: kb } : {}),
    });
    return result;
  } catch (err) {
    const text = short(err);
    if (/message is not modified/i.test(text)) return true;
    console.warn('[ui] edit plain:', text);
  }
  try {
    const kb = rowsToPlain(rows);
    return await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: plainText(markdown).replace(/<[^>]+>/g, ''),
      disable_web_page_preview: true,
      ...(kb ? { reply_markup: kb } : {}),
    });
  } catch (err) {
    const text = short(err);
    if (/message is not modified/i.test(text)) return true;
    console.warn('[ui] edit raw:', text);
    return null;
  }
}

export async function deleteMessage(chatId, messageId) {
  if (!chatId || !messageId) return false;
  try {
    await api.deleteMessage({ chat_id: chatId, message_id: messageId });
    return true;
  } catch {
    return false;
  }
}

/** Обычный текст с необязательной inline-клавиатурой (ошибки, служебное). */
export async function sendPlainText(chatId, text, rows) {
  return sendPlain(chatId, upgradeEmojis(mdBold(String(text))), rows);
}

/** Ответ ИИ: rich-сообщение, кнопки — в тексте (<tg-button-row>), не клавиатурой. */
export async function sendAnswer(chatId, answer, model, { note = '', rows: extra = [], image = COVER_URLS.answer } = {}) {
  const rows = [];
  for (const row of extra) if (Array.isArray(row) && row.length) rows.push(row);
  // Чертежи из <svg> превращаются в PNG и встают на свои места в тексте.
  const prepared = await prepareAnswer(answer);
  // Подсказка про Mini App — только если чертёж был, а собрать картинку не вышло.
  const lostFigure =
    /<svg\b/i.test(String(answer || '')) && !prepared.media.length && !prepared.photos.length;
  const markdown = answerMarkdown(prepared.text, model, {
    note: note || (lostFigure ? 'Чертёж к задаче открывается в Mini App.' : ''),
    image,
  });
  const full = rows.length ? `${markdown}\n\n${rowsToRich(rows)}` : markdown;
  const rich = { markdown: full };
  if (prepared.media.length) rich.media = prepared.media;
  try {
    return await api.sendRichMessage({
      chat_id: chatId,
      rich_message: rich,
    });
  } catch (err) {
    console.warn('[ui] sendAnswer:', short(err));
    const sent = await sendPlain(chatId, full, rows);
    // Если rich-транспорт не прошёл, чертежи всё равно не теряем.
    if (prepared.photos.length) await sendFigurePhotos(chatId, prepared.photos);
    return sent;
  }
}

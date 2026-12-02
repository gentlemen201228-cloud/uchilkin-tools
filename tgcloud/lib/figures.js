/* lib/figures.js — чертежи из ответа ИИ → картинки внутри rich-сообщения.

   Rich Markdown не умеет рисовать SVG. Зато Telegram принимает медиа прямо
   в sendRichMessage: в тексте ставим ссылку ![](tg://photo?id=figN), а в
   rich_message.media кладём PNG с этим id. Картинка встаёт ровно в том месте
   ответа, где стоял <svg> — то есть рядом с номером задания, к которому
   относится чертёж.

   SVG рендерим настоящим resvg (WebAssembly), поэтому линии, дуги, текст и
   дроби выглядят так же, как в браузере. Шрифт — Manrope, фон — бумага сайта. */

import { api, InputFile } from 'sdk';
import { Resvg, initWasm } from './resvg/index.js';
import { RESVG_WASM_B64 } from './resvg/wasm.js';
import { MANROPE_B64 } from './resvg/font.js';

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 → Uint8Array. В runtime нет atob, поэтому декодируем сами. */
function decodeB64(input) {
  const text = String(input || '');
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '=') break;
    const value = B64_ALPHABET.indexOf(ch);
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

const PAPER = '#fcfcfa';
const INK = '#202621';
const MAX_FIGURES = 4;
const MAX_SVG_CHARS = 12_000;

let ready = null;
let wasmBytes = null;
let fontBytes = null;

/** resvg инициализируется один раз на инстанс: wasm весит 2.5 МБ. */
function ensureResvg() {
  if (!ready) {
    wasmBytes = wasmBytes || decodeB64(RESVG_WASM_B64);
    fontBytes = fontBytes || decodeB64(MANROPE_B64);
    ready = initWasm(wasmBytes).catch((err) => {
      ready = null;
      throw err;
    });
  }
  return ready;
}

/** Убираем всё, что не нужно (и потенциально опасно) в SVG от модели. */
function sanitizeSvg(raw) {
  let svg = String(raw || '').slice(0, MAX_SVG_CHARS);
  svg = svg.replace(/<!--[\s\S]*?-->/g, '');
  // Внешние картинки, скрипты и стили в чертеже не нужны.
  svg = svg.replace(
    /<\s*(script|style|foreignObject|image|iframe|object|embed)\b[\s\S]*?<\s*\/\s*\1\s*>/gi,
    '',
  );
  svg = svg.replace(/<\s*(script|style|foreignObject|image|iframe|object|embed)\b[^>]*\/?>/gi, '');
  // События и внешние ссылки.
  svg = svg.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  svg = svg.replace(/\s(?:xlink:)?href\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // currentColor в wasm-рендере без CSS-контекста — просто чёрный; фиксируем
  // цвет сайта, чтобы он не зависел от клиента Telegram.
  svg = svg.replace(/currentColor/gi, INK);
  // У корня обязательно fill="none": иначе stroke-only пути заливаются чёрным
  // (та же ошибка, что была с маскотом на обложках).
  svg = svg.replace(/<svg\b([^>]*)>/i, (all, attrs) => {
    let next = attrs;
    if (!/\bfill\s*=/i.test(next)) next += ` fill="none"`;
    if (!/\bxmlns\s*=/i.test(next)) next += ' xmlns="http://www.w3.org/2000/svg"';
    return `<svg${next}>`;
  });
  // Подписи без fill при fill="none" были бы невидимыми.
  svg = svg.replace(/<text\b([^>]*)>/gi, (all, attrs) =>
    /\bfill\s*=/i.test(attrs) ? all : `<text${attrs} fill="${INK}">`,
  );
  return svg;
}

function logicalWidth(svg) {
  const box = svg.match(/viewBox\s*=\s*["']([^"']+)["']/i);
  if (box) {
    const parts = box[1].trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && parts[2] > 0) return parts[2];
  }
  const width = svg.match(/\bwidth\s*=\s*["']([\d.]+)/i);
  if (width && Number(width[1]) > 0) return Number(width[1]);
  return 320;
}

/** SVG → PNG. Ширина кратна исходной: на телефоне чертёж остаётся резким. */
function renderFigure(raw) {
  const svg = sanitizeSvg(raw);
  const width = Math.min(1000, Math.max(480, Math.round(logicalWidth(svg) * 2)));
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    background: PAPER,
    font: {
      fontBuffers: [fontBytes],
      loadSystemFonts: false,
      defaultFontFamily: 'Manrope',
      sansSerifFamily: 'Manrope',
    },
  });
  try {
    const image = resvg.render();
    try {
      return image.asPng();
    } finally {
      image.free();
    }
  } finally {
    resvg.free();
  }
}

/** Запасной путь: rich-сообщение не прошло — отдаём чертежи отдельными фото. */
export async function sendFigurePhotos(chatId, photos) {
  for (const photo of photos || []) {
    try {
      await api.sendPhoto({
        chat_id: chatId,
        photo: new InputFile(photo.png, `${photo.id}.png`, { type: 'image/png' }),
        disable_notification: true,
      });
    } catch (err) {
      console.warn('[figures] sendPhoto:', String(err?.description || err?.message || err).slice(0, 160));
    }
  }
}

/**
 * Модель часто прячет чертёж в ```svg-блок. Снимаем обёртку заранее, иначе
 * после вырезания <svg> в тексте останется пустой блок кода, а картинка
 * внутри него превратится в текст.
 */
function unwrapSvgFences(s) {
  return String(s).replace(
    /```[a-zA-Z0-9_-]*[ \t]*\r?\n[ \t]*(<svg\b[\s\S]*?<\/svg>)[ \t]*\r?\n?```/gi,
    '$1',
  );
}

/**
 * Готовит ответ к отправке: вырезает <svg>, рендерит их в PNG и расставляет
 * ссылки tg://photo ровно там, где стояли чертежи.
 *
 * @returns {{text: string, media: Array, photos: Array<{id: string, png: Uint8Array}>}}
 */
export async function prepareAnswer(answer, { maxFigures = MAX_FIGURES } = {}) {
  const raw = unwrapSvgFences(answer);
  if (!/<svg\b/i.test(raw)) return { text: raw, media: [], photos: [] };

  try {
    await ensureResvg();
  } catch (err) {
    console.warn('[figures] resvg init:', String(err?.message || err).slice(0, 160));
    return {
      text: raw.replace(/<svg\b[\s\S]*?<\/svg>/gi, '').replace(/\n{3,}/g, '\n\n').trim(),
      media: [],
      photos: [],
    };
  }

  const media = [];
  const photos = [];
  let text = '';
  let last = 0;
  let made = 0;

  for (const match of raw.matchAll(/<svg\b[\s\S]*?<\/svg>/gi)) {
    text += raw.slice(last, match.index);
    last = match.index + match[0].length;
    if (made >= maxFigures) continue;
    try {
      const png = renderFigure(match[0]);
      made += 1;
      const id = `fig${made}`;
      media.push({
        id,
        media: { type: 'photo', media: new InputFile(png, `${id}.png`, { type: 'image/png' }) },
      });
      photos.push({ id, png });
      text += `\n\n![](tg://photo?id=${id})\n\n`;
    } catch (err) {
      console.warn('[figures] render:', String(err?.message || err).slice(0, 160));
    }
  }
  text += raw.slice(last);

  return {
    text: text.replace(/\n{3,}/g, '\n\n').trim(),
    media,
    photos,
  };
}

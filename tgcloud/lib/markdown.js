// lib/markdown.js — чистые функции форматирования Rich Markdown (без импортов SDK),
// чтобы их можно было покрыть обычными юнит-тестами.

/**
 * Нормализация заголовков: эмодзи перед `##` переносится ПОСЛЕ `##`,
 * иначе Telegram печатает `##` как обычный текст.
 * Поддерживаются и «голые» эмодзи, и готовые <tg-emoji emoji-id="…">…</tg-emoji>.
 * @param {string} s
 * @returns {string}
 */
export function normalizeHeadings(s) {
  return String(s).split('\n').map((line) => {
    const m = line.match(/^(\s*)((?:<tg-emoji\b[\s\S]*?<\/tg-emoji>|[\p{Extended_Pictographic}][\p{Extended_Pictographic}\uFE0F\u200D\s]*?))\s*(#{1,6}\s+.*)$/u);
    if (!m) return line;
    return m[1] + m[3].replace(/^(#{1,6})\s+/, `$1 ${m[2].trim()} `);
  }).join('\n');
}

/**
 * `**жирный**` → `<b>жирный</b>`: Rich Markdown не понимает `**`, но понимает теги.
 * Внутри `кода` и ```блоков``` звёздочки не трогаем — иначе испортим пример.
 */
export function mdBold(s) {
  return String(s)
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 ? part : part.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')))
    .join('');
}

/**
 * Убрать обёртку ```markdown … ```, если она покрывает весь ответ:
 * иначе Telegram покажет решение как моноширинный код.
 */
export function unwrapCodeFence(s) {
  const text = String(s || '').trim();
  const m = text.match(/^```[a-zA-Z0-9_-]*[ \t]*\n([\s\S]*?)\n?```$/);
  return m ? m[1].trim() : text;
}

/**
 * Развернуть блоки кода, внутри которых только markdown-таблица:
 * модель иногда прячет её в ```, а Telegram в коде таблицу не рисует.
 */
export function unwrapTableFences(s) {
  return String(s || '').replace(/```[a-zA-Z0-9_-]*[ \t]*\n([\s\S]*?)\n?```/g, (all, inner) => {
    const lines = String(inner)
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const isTable =
      lines.length >= 2 && lines.every((line) => /^\|.*\|$/.test(line));
    return isTable ? lines.join('\n') : all;
  });
}

/** Экранирование пользовательского текста (HTML-сущности). */
export function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Атрибут HTML-тега: экранирование значения. */
function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Текст кнопки без разметки, но с сохранением премиум-эмодзи (<tg-emoji>). */
function plainLabel(text) {
  return String(text)
    .replace(/<\/?(?:b|i|u|s|code|mark|tg-spoiler)>/gi, '')
    .replace(/<a\b[^>]*>|<\/a>/gi, '')
    .trim();
}

/** Первая строка — markdown-блок (заголовок/список/таблица/цитата)? */
export function startsWithBlock(text) {
  const first = String(text).split('\n')[0].trimStart();
  return /^(#{1,6}\s|>|\||[-*+]\s|\d+\.\s)/.test(first);
}

/**
 * Entities сообщения Telegram → Markdown (`**жирный**`, `*курсив*`, `` `код` ``,
 * `[текст](ссылка)`). Для доверенного текста (админ): markdown в тексте
 * сохраняется как есть, клиентское форматирование — дозаворачивается.
 */
export function entitiesToMarkdown(text, entities = []) {
  const t = String(text || '');
  if (!entities?.length) return t;
  const wrap = { bold: '**', italic: '*', underline: '__', strikethrough: '~~', code: '`' };
  let out = t;
  for (const e of [...entities].sort((a, b) => b.offset - a.offset)) {
    const start = e.offset;
    const end = e.offset + e.length;
    const frag = t.slice(start, end);
    let wrapped;
    if (e.type === 'custom_emoji') {
      // Премиум-эмодзи пользователя: сохраняем ИМЕННО его (id из entity).
      wrapped = e.custom_emoji_id
        ? `<tg-emoji emoji-id="${e.custom_emoji_id}">${frag}</tg-emoji>`
        : frag;
    } else if (e.type === 'text_link') wrapped = `[${frag}](${e.url})`;
    else if (e.type === 'text_mention') wrapped = `[${frag}](tg://user?id=${e.user?.id || 0})`;
    else if (wrap[e.type]) wrapped = `${wrap[e.type]}${frag}${wrap[e.type]}`;
    else continue;
    out = out.slice(0, start) + wrapped + out.slice(end);
  }
  return out;
}

/**
 * Entities сообщения Telegram → безопасный HTML (<b>, <i>, <u>, <s>, <code>,
 * <a href>…). Для недоверенного текста (пользователи): остальное экранируется,
 * поэтому Rich-парсер не сломается на «<», «*» и скобках.
 */
export function entitiesToHtml(text, entities = []) {
  const t = String(text || '');
  const tag = { bold: 'b', italic: 'i', underline: 'u', strikethrough: 's', spoiler: 'tg-spoiler', code: 'code', pre: 'pre' };
  let out = '';
  let pos = 0;
  for (const e of [...(entities || [])].sort((a, b) => a.offset - b.offset)) {
    if (e.offset < pos || e.offset + e.length > t.length) continue; // пересечения/выход за границы
    out += escHtml(t.slice(pos, e.offset));
    const frag = escHtml(t.slice(e.offset, e.offset + e.length));
    let wrapped;
    if (e.type === 'custom_emoji') {
      wrapped = e.custom_emoji_id
        ? `<tg-emoji emoji-id="${escAttr(e.custom_emoji_id)}">${frag}</tg-emoji>`
        : frag;
    } else if (e.type === 'text_link') wrapped = `<a href="${escAttr(e.url)}">${frag}</a>`;
    else if (e.type === 'text_mention') wrapped = `<a href="tg://user?id=${Number(e.user?.id) || 0}">${frag}</a>`;
    else if (tag[e.type]) wrapped = `<${tag[e.type]}>${frag}</${tag[e.type]}>`;
    else wrapped = frag;
    out += wrapped;
    pos = e.offset + e.length;
  }
  out += escHtml(t.slice(pos));
  return out;
}

/** RichText-сущность → HTML-тег (для rich_message.blocks). */
function richTextToHtmlTag(rt) {
  if (rt == null) return '';
  if (typeof rt === 'string') return rt;
  if (Array.isArray(rt)) return rt.map(richTextToHtmlTag).join('');
  if (typeof rt !== 'object') return String(rt);
  const inner = () => richTextToHtmlTag(rt.text ?? rt.content ?? rt.alternative_text ?? '');
  switch (rt.type) {
    case 'bold': return `<b>${inner()}</b>`;
    case 'italic': return `<i>${inner()}</i>`;
    case 'underline': return `<u>${inner()}</u>`;
    case 'strikethrough': return `<s>${inner()}</s>`;
    case 'spoiler': return `<tg-spoiler>${inner()}</tg-spoiler>`;
    case 'code': return `<code>${inner()}</code>`;
    case 'marked': return `<mark>${inner()}</mark>`;
    case 'custom_emoji': {
      // У custom_emoji нет text — только alternative_text (иногда text).
      const alt = richTextToHtmlTag(rt.alternative_text ?? rt.text ?? '');
      return rt.custom_emoji_id
        ? `<tg-emoji emoji-id="${escAttr(rt.custom_emoji_id)}">${alt}</tg-emoji>`
        : alt;
    }
    case 'url':
      return rt.url ? `<a href="${escAttr(rt.url)}">${inner()}</a>` : inner();
    case 'email_address':
      return rt.email_address ? `<a href="mailto:${escAttr(rt.email_address)}">${inner()}</a>` : inner();
    case 'phone_number':
    case 'anchor_link':
    case 'reference_link':
    case 'date_time':
      return inner();
    case 'text_mention':
      return rt.user?.id ? `<a href="tg://user?id=${rt.user.id}">${inner()}</a>` : inner();
    case 'mathematical_expression':
      return rt.expression ? `<code>${escHtml(rt.expression)}</code>` : '';
    default:
      return inner();
  }
}

/** RichText (строка | массив | объект) → HTML-строка. */
export function richTextsToHtml(rt) {
  if (rt == null) return '';
  if (Array.isArray(rt)) return rt.map(richTextToHtmlTag).join('');
  return richTextToHtmlTag(rt);
}

/**
 * RichText (документация api_15): строка | массив RichText | объект типа
 * bold/italic/underline/strikethrough/spoiler/code/marked/custom_emoji/url/
 * text_mention/... c полем text. → markdown/HTML-теги для Rich Message.
 */
export function richTextToMarkdown(rt) {
  if (rt == null) return '';
  if (typeof rt === 'string') return rt;
  if (Array.isArray(rt)) return rt.map(richTextToMarkdown).join('');
  if (typeof rt !== 'object') return String(rt);
  const inner = () => richTextToMarkdown(rt.text ?? rt.content ?? rt.alternative_text ?? '');
  switch (rt.type) {
    case 'bold': return `**${inner()}**`;
    case 'italic': return `*${inner()}*`;
    case 'underline': return `<u>${inner()}</u>`;
    case 'strikethrough': return `~~${inner()}~~`;
    case 'spoiler': return `||${inner()}||`;
    case 'code': return `\`${inner()}\``;
    case 'marked': return `==${inner()}==`;
    case 'custom_emoji':
      return rt.custom_emoji_id
        ? `<tg-emoji emoji-id="${rt.custom_emoji_id}">${inner()}</tg-emoji>`
        : inner();
    case 'url':
    case 'email_address':
    case 'phone_number':
    case 'anchor_link':
      return rt.url ? `[${inner()}](${rt.url})` : inner();
    case 'text_mention':
      return rt.user?.id ? `[${inner()}](tg://user?id=${rt.user.id})` : inner();
    default:
      return inner();
  }
}

/** Глубокий поиск первого file_id в блоке (формы медиа-блоков различаются). */
function findFileId(block) {
  let found = null;
  const walk = (v) => {
    if (found || v == null || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (typeof v.file_id === 'string') { found = v.file_id; return; }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(block);
  return found;
}

/**
 * Входящий rich_message пользователя (Message.rich_message.blocks) →
 * HTML-текст + buttons + первое медиа. Отличается от markdown-версии тем, что
 * форматирование переводится в HTML-теги (<b>, <i>, <u>, <s>, <tg-spoiler>,
 * <code>, <a>, <tg-emoji>), которые понимает Rich Message.
 */
export function richBlocksToHtml(blocks) {
  const out = [];
  const mediaList = [];
  const buttons = [];
  const take = (kind, block) => {
    // Массив вариантов одной фотографии (PhotoSize[]) → ОДНО крупнейшее фото
    // (последний элемент). Слайд-шоу = несколько таких массивов → несколько фото.
    const walk = (v) => {
      if (v == null || typeof v !== 'object') return;
      if (Array.isArray(v)) {
        if (v.length && typeof v[0] === 'object' && typeof v[0].file_id === 'string') {
          const last = v[v.length - 1];
          if (last?.file_id) mediaList.push({ kind, fileId: last.file_id });
          return; // варианты размеров — внутрь не идём
        }
        for (const x of v) walk(x);
        return;
      }
      if (typeof v.file_id === 'string') { mediaList.push({ kind, fileId: v.file_id }); return; }
      for (const k of Object.keys(v)) walk(v[k]);
    };
    walk(block);
  };
  const pushCaption = (b) => {
    const cap = b?.caption?.text ?? b?.caption;
    const html = cap != null ? richTextsToHtml(cap) : '';
    if (html) out.push(html);
  };
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'collage' || b.type === 'slideshow') { take('photo', b); pushCaption(b); continue; }
    const mediaKinds = ['photo', 'video', 'document', 'audio', 'animation', 'voice_note'];
    if (mediaKinds.includes(b.type)) {
      const kind = b.type === 'voice_note' ? 'voice' : b.type;
      const fid = findFileId(b);
      if (fid && !mediaList.some((m) => m.fileId === fid)) mediaList.push({ kind, fileId: fid });
      pushCaption(b);
      continue;
    }
    if (b.type === 'buttons') {
      // Кнопки исходного rich-сообщения → inline-кнопки нового бота.
      if (Array.isArray(b.buttons)) {
        for (const btn of b.buttons) {
          const btnText = btn.text != null ? richTextsToHtml(btn.text) : '';
          const cleanText = plainLabel(btnText);
          if (!cleanText) continue;
          const button = { text: cleanText };
          if (btn.url) button.url = btn.url;
          else if (btn.callback_data != null) button.data = String(btn.callback_data);
          else if (btn.web_app?.url) button.url = btn.web_app.url;
          if (btn.style) button.style = btn.style;
          buttons.push(button);
        }
      }
      continue;
    }
    if (b.type === 'anchor') continue;
    if (b.type === 'divider') { out.push('---'); continue; }
    if (b.type === 'section_heading' || b.type === 'heading') {
      const size = Math.min(6, Math.max(1, Number(b.size) || 2));
      out.push(`${'#'.repeat(size)} ${richTextsToHtml(b.text)}`);
      continue;
    }
    if (b.type === 'block_quotation') {
      const inner = b.blocks ? richBlocksToHtml(b.blocks).text : richTextsToHtml(b.text);
      if (inner) out.push(inner.split('\n').map((l) => `> ${l}`).join('\n'));
      continue;
    }
    if (b.type === 'paragraph' || b.type === 'footer' || b.type === 'pull_quotation' || b.type === 'expandable_block_quotation') {
      const line = richTextsToHtml(b.text);
      if (b.type !== 'paragraph' && line) out.push(`> ${line}`);
      else out.push(line);
      continue;
    }
    if (b.type === 'list') {
      const items = Array.isArray(b.items) ? b.items : [];
      items.forEach((it, i) => {
        const line = typeof it === 'string'
          ? it
          : (it?.text != null
            ? richTextsToHtml(it.text)
            : (it?.blocks ? richBlocksToHtml(it.blocks).text.replace(/\n+/g, ' ') : ''));
        const label = typeof it === 'object' && it?.label ? `${it.label} ` : '';
        const ordered = Boolean(b.ordered || (typeof it === 'object' && it?.type));
        out.push(ordered ? `${i + 1}. ${label}${line}` : `- ${label}${line}`);
      });
      continue;
    }
    if (b.type === 'table') {
      // Telegram присылает таблицу в поле cells: массив рядов, каждый ряд —
      // массив RichBlockTableCell ({ text, is_header, colspan, ... }).
      const rows = Array.isArray(b.cells) ? b.cells : (Array.isArray(b.rows) ? b.rows : []);
      rows.forEach((r, ri) => {
        const cells = (Array.isArray(r) ? r : (r?.cells || []))
          .map((c) => (typeof c === 'string' ? c : richTextsToHtml(c?.text ?? '')));
        out.push(`| ${cells.join(' | ')} |`);
        if (ri === 0) out.push(`|${cells.map(() => ':--').join('|')}|`);
      });
      continue;
    }
    if (b.type === 'preformatted') {
      out.push('<pre>\n' + richTextsToHtml(b.text) + '\n</pre>');
      continue;
    }
    if (b.type === 'details') {
      const summary = b.summary ? richTextsToHtml(b.summary) : '';
      const content = b.blocks ? richBlocksToHtml(b.blocks).text : '';
      out.push(`<details>\n<summary>${summary}</summary>\n${content}</details>`);
      continue;
    }
    if (typeof b.text !== 'undefined') out.push(richTextsToHtml(b.text));
  }
  const uniq = [];
  for (const m of mediaList) if (!uniq.some((x) => x.fileId === m.fileId)) uniq.push(m);
  return { text: out.join('\n').trim(), mediaList: uniq, media: uniq[0] || null, buttons };
}

/**
 * Входящий rich_message пользователя (Message.rich_message.blocks) →
 * markdown-текст + первое медиа. Оставлено для совместимости.
 */
export function richBlocksToMarkdown(blocks) {
  const conv = richBlocksToHtml(blocks);
  return { text: conv.text, mediaList: conv.mediaList, media: conv.media, buttons: conv.buttons };
}

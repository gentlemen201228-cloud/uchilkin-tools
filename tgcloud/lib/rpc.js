import { db, EndpointError } from 'sdk';
import { and, asc, desc, eq, gt, or, sql } from 'sdk/db';
import {
  attachments,
  bookIndex,
  bookParts,
  bookPages,
  books,
  botSessions,
  chats,
  classInvites,
  classMaterials,
  formats,
  formatVersions,
  learnerProfiles,
  lessons,
  messages,
  schoolClasses,
  settings,
  users,
  variants,
} from '../schema.js';
import { consumeRate, randomId } from './security.js';
import {
  catalogSubjects,
  listCatalog,
  selectCatalogBook,
  selectedCatalogList,
} from './catalog.js';
import {
  ensureSettings,
  ensureUser,
  iso,
  patchSettings,
  publicSettings,
  telegramUser,
} from './account.js';
import { askLlm, warmAiProxy } from './llm.js';
import { getIndexText } from './book-index.js';
import { getServiceKey } from './service.js';
import { buildMessages } from './prompt.js';
import {
  MAX_PAGE_IMAGES,
  addPages,
  bookToApi,
  addPart,
  addPartFile,
  failBook,
  indexVisionChunk,
  tocBook,
  encodeBase64,
  finishBook,
  getBookRow,
  getPart,
  getPartsMeta,
  listBooks,
  locatePages,
  pageTexts,
  prepareBook,
  queueBook,
  reindexParagraphs,
  removeBook,
  rescanBook,
} from './books.js';
import {
  completeOnboarding,
  createClass,
  createFormat,
  deleteFormat,
  fixDrawing,
  formatHistory,
  formatVersion,
  getClassData,
  getFormat,
  getInvite,
  getVariant,
  learnerFor,
  leaveClass,
  listFormats,
  listVariants,
  profileToApi,
  publishVariant,
  previewFormat,
  resetInvite,
  saveProfile,
  updateFormat,
} from './community.js';
import {
  askLesson,
  checkLesson,
  createLesson,
  deleteLesson,
  generateLesson,
  getLesson,
  listLessons,
  saveLessonCards,
} from './lessons.js';
import {
  createAttachments,
  createAttachmentFiles,
  deleteAttachment,
  linkAttachments,
  listAttachments,
  loadAttachments,
} from './attachments.js';

/* Один endpoint для всех запросов Mini App: платформа умеет вызывать только
   функции по имени, поэтому путь и метод приходят внутри input. */

const newId = randomId;

function parseParagraphs(raw) {
  if (Array.isArray(raw)) return raw.map(String).slice(0, 60);
  try {
    const list = JSON.parse(String(raw || '[]'));
    return Array.isArray(list) ? list.map(String).slice(0, 60) : [];
  } catch {
    return [];
  }
}

function chatToApi(row) {
  return {
    id: row.id,
    user_id: String(row.userId),
    subject: row.subject || '',
    paragraphs: parseParagraphs(row.paragraphs),
    system_prompt: row.systemPrompt || '',
    kind: row.kind || 'chat',
    due_date: row.dueDate || null,
    class_id: row.classId || null,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  };
}

function messageToApi(row) {
  return {
    id: row.id,
    chat_id: row.chatId,
    user_id: String(row.userId),
    role: row.role,
    content: row.content || '',
    reasoning: row.reasoning || '',
    model: row.model || '',
    think_seconds: Number(row.thinkSeconds || 0),
    variant: row.variant ?? null,
    client_id: row.clientId ?? null,
    created_at: iso(row.createdAt),
  };
}

async function getOwnChat(userId, id) {
  const row = await db.select().from(chats).where(eq(chats.id, id)).get();
  if (!row || row.userId !== userId) throw new EndpointError('Чат не найден', { code: 'NOT_FOUND' });
  return row;
}

/** Свой чат или общая контрольная класса: в неё может писать любой одноклассник. */
async function getChatAccess(userId, id) {
  const row = await db.select().from(chats).where(eq(chats.id, id)).get();
  if (!row) throw new EndpointError('Чат не найден', { code: 'NOT_FOUND' });
  // Общая КР класса: решения по вариантам видят все одноклассники, включая автора.
  const profile = await learnerFor(userId);
  const shared =
    row.kind === 'kr' && Boolean(row.classId) && Boolean(profile?.classId) && row.classId === profile.classId;
  if (row.userId !== userId && !shared) {
    throw new EndpointError('Чат не найден', { code: 'NOT_FOUND' });
  }
  return { chat: row, shared };
}

async function listChats(userId, kind) {
  const profile = await learnerFor(userId);
  const sharedWhere = profile?.classId
    ? and(eq(chats.kind, 'kr'), eq(chats.classId, profile.classId))
    : null;
  const where = sharedWhere
    ? or(
        kind ? and(eq(chats.userId, userId), eq(chats.kind, kind)) : eq(chats.userId, userId),
        sharedWhere,
      )
    : kind
      ? and(eq(chats.userId, userId), eq(chats.kind, kind))
      : eq(chats.userId, userId);
  const rows = await db.select().from(chats).where(where).orderBy(desc(chats.updatedAt)).all();

  const asks = await db
    .select({ chatId: messages.chatId, createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.userId, userId), eq(messages.role, 'user')))
    .all();
  const lastAsk = new Map();
  for (const row of asks) {
    const at = iso(row.createdAt) || '';
    if (!lastAsk.has(row.chatId) || lastAsk.get(row.chatId) < at) lastAsk.set(row.chatId, at);
  }

  return rows.map((row) => ({ ...chatToApi(row), last_ask_at: lastAsk.get(row.id) || null }));
}

async function createChat(userId, body) {
  const kind = ['chat', 'kr', 'catchup'].includes(body?.kind) ? body.kind : 'chat';
  const profile = kind === 'kr' ? await learnerFor(userId) : null;
  const now = new Date();
  const row = {
    id: newId('chat'),
    userId,
    subject: String(body?.subject ?? '').slice(0, 200),
    title: String(body?.title ?? '').slice(0, 200),
    kind,
    paragraphs: JSON.stringify(parseParagraphs(body?.paragraphs)),
    systemPrompt: String(body?.system_prompt ?? '').slice(0, 8000),
    dueDate: body?.due_date ? String(body.due_date).slice(0, 40) : null,
    classId: profile?.classId ?? null,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(chats).values(row).run();
  return chatToApi(row);
}

async function getChat(userId, id) {
  const { chat, shared } = await getChatAccess(userId, id);
  const own = await db
    .select()
    .from(messages)
    .where(and(eq(messages.chatId, id), eq(messages.userId, userId)))
    .orderBy(asc(messages.createdAt))
    .all();
  // Решения по вариантам, залитые одноклассником, видят все: зелёные кнопки и просмотр.
  const sharedRows = shared
    ? await db
        .select()
        .from(messages)
        .where(and(eq(messages.chatId, id), eq(messages.role, 'assistant')))
        .orderBy(asc(messages.createdAt))
        .all()
    : [];
  const byId = new Map();
  for (const row of [...own, ...sharedRows]) {
    if (row.role === 'assistant' && row.userId !== userId && row.variant == null) continue;
    byId.set(row.id, row);
  }
  const rows = [...byId.values()].sort(
    (a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0),
  );
  // В общем КР-чате чужие личные фото задания не показываем: только свои файлы.
  // Решения вариантов приходят текстом, а не вложениями.
  const attachRows = await listAttachments(userId, id);
  return {
    chat: chatToApi(chat),
    messages: rows.map(messageToApi),
    attachments: attachRows,
  };
}

async function updateChat(userId, id, body) {
  const chat = await getOwnChat(userId, id);
  const next = {};
  if ('subject' in (body || {})) next.subject = String(body.subject ?? '').slice(0, 200);
  if ('paragraphs' in (body || {}) && Array.isArray(body.paragraphs)) {
    next.paragraphs = JSON.stringify(parseParagraphs(body.paragraphs));
  }
  if ('system_prompt' in (body || {})) next.systemPrompt = String(body.system_prompt ?? '').slice(0, 8000);
  if ('due_date' in (body || {})) next.dueDate = body.due_date ? String(body.due_date).slice(0, 40) : null;
  if (!Object.keys(next).length) throw new EndpointError('Нечего менять', { code: 'EMPTY_PATCH' });
  next.updatedAt = new Date();
  await db.update(chats).set(next).where(eq(chats.id, chat.id)).run();
  const fresh = await getOwnChat(userId, id);
  return { chat: chatToApi(fresh) };
}

async function deleteChat(userId, id) {
  await getOwnChat(userId, id);
  await db.delete(attachments).where(and(eq(attachments.userId, userId), eq(attachments.chatId, id))).run();
  await db.delete(messages).where(eq(messages.chatId, id)).run();
  await db.delete(chats).where(eq(chats.id, id)).run();
  return {};
}

/**
 * Полное удаление аккаунта и связанных данных. Общие КР класса не теряются:
 * чат и владение классом переходят другому участнику. Личные файлы, книги,
 * оформления, варианты, уроки, сообщения и профиль удаляются.
 */
async function deleteAccount(userId) {
  const profile = await learnerFor(userId);
  const classId = profile?.classId ?? null;
  const ownChats = await db.select().from(chats).where(eq(chats.userId, userId)).all();
  const ownBookRows = await db.select({ id: books.id }).from(books).where(eq(books.userId, userId)).all();
  const ownFormatRows = await db.select({ id: formats.id }).from(formats).where(eq(formats.userId, userId)).all();

  let nextOwner = null;
  let ownsClass = false;
  if (classId) {
    const cls = await db.select().from(schoolClasses).where(eq(schoolClasses.id, classId)).get();
    ownsClass = cls?.ownerId === userId;
    const members = await db
      .select({ userId: learnerProfiles.userId })
      .from(learnerProfiles)
      .where(eq(learnerProfiles.classId, classId))
      .all();
    nextOwner = members.find((row) => row.userId !== userId)?.userId ?? null;
  }

  // Свои КР-чаты класса оставляем одноклассникам; личные — удаляем целиком.
  for (const chat of ownChats) {
    let heir = null;
    if (chat.kind === 'kr' && chat.classId) {
      const members = await db
        .select({ userId: learnerProfiles.userId })
        .from(learnerProfiles)
        .where(eq(learnerProfiles.classId, chat.classId))
        .all();
      heir = members.find((row) => row.userId !== userId)?.userId ?? null;
    }
    if (heir) {
      await db.update(chats).set({ userId: heir }).where(eq(chats.id, chat.id)).run();
      await db
        .delete(messages)
        .where(and(eq(messages.chatId, chat.id), eq(messages.userId, userId)))
        .run();
    } else {
      await db.delete(attachments).where(eq(attachments.chatId, chat.id)).run();
      await db.delete(messages).where(eq(messages.chatId, chat.id)).run();
      await db.delete(chats).where(eq(chats.id, chat.id)).run();
    }
  }

  // Вложения и сообщения в чужих чатах (например, общий КР класса).
  await db.delete(attachments).where(eq(attachments.userId, userId)).run();
  await db.delete(messages).where(eq(messages.userId, userId)).run();

  for (const book of ownBookRows) {
    await db.delete(bookParts).where(eq(bookParts.bookId, book.id)).run();
    await db.delete(bookPages).where(eq(bookPages.bookId, book.id)).run();
    await db.delete(bookIndex).where(eq(bookIndex.bookId, book.id)).run();
    await db
      .delete(classMaterials)
      .where(and(eq(classMaterials.kind, 'textbook'), eq(classMaterials.materialId, book.id)))
      .run();
  }
  await db.delete(books).where(eq(books.userId, userId)).run();

  for (const format of ownFormatRows) {
    await db.delete(formatVersions).where(eq(formatVersions.formatId, format.id)).run();
    await db
      .delete(classMaterials)
      .where(and(eq(classMaterials.kind, 'format'), eq(classMaterials.materialId, format.id)))
      .run();
  }
  await db.delete(formats).where(eq(formats.userId, userId)).run();

  await db.delete(variants).where(eq(variants.userId, userId)).run();
  await db.delete(lessons).where(eq(lessons.userId, userId)).run();

  if (classId) {
    if (ownsClass && nextOwner) {
      await db.update(schoolClasses).set({ ownerId: nextOwner }).where(eq(schoolClasses.id, classId)).run();
    } else if (ownsClass || !nextOwner) {
      // Последний участник: класса и его общих материалов больше нет.
      await db.run(sql`DELETE FROM messages WHERE chat_id IN (SELECT id FROM chats WHERE class_id = ${classId})`);
      await db.run(sql`DELETE FROM attachments WHERE chat_id IN (SELECT id FROM chats WHERE class_id = ${classId})`);
      await db.delete(chats).where(eq(chats.classId, classId)).run();
      await db.delete(classInvites).where(eq(classInvites.classId, classId)).run();
      await db.delete(classMaterials).where(eq(classMaterials.classId, classId)).run();
      await db.delete(schoolClasses).where(eq(schoolClasses.id, classId)).run();
    }
  }

  await db.run(sql`DELETE FROM rate_limits WHERE bucket LIKE ${`%:${userId}`}`);
  await db.delete(botSessions).where(eq(botSessions.tgId, userId)).run();
  await db.delete(learnerProfiles).where(eq(learnerProfiles.userId, userId)).run();
  await db.delete(settings).where(eq(settings.userId, userId)).run();
  await db.delete(users).where(eq(users.tgId, userId)).run();
  return { ok: true };
}

/** Страницы учебника картинками: максимум 4 и умеренный вес, иначе тело запроса к ИИ не пролезет. */
const MAX_IMAGE_BASE64 = 2_000_000;
const MAX_IMAGES_TOTAL_BASE64 = 6_000_000;

function parsePageImages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  let total = 0;
  for (const item of raw.slice(0, MAX_PAGE_IMAGES)) {
    const url = String(item?.data_url || '');
    const bookId = String(item?.book_id || '');
    const page = Math.max(1, Number(item?.page) || 0);
    if (!bookId || !page) continue;
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(url)) continue;
    if (url.length > MAX_IMAGE_BASE64) continue;
    total += url.length;
    if (total > MAX_IMAGES_TOTAL_BASE64) break;
    out.push({ book_id: bookId, page, data_url: url });
  }
  return out;
}

function parsePageRefs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw.slice(0, 8)) {
    const bookId = String(item?.book_id || '');
    const page = Math.max(1, Number(item?.page) || 0);
    if (!bookId || !page) continue;
    const key = `${bookId}:${page}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ book_id: bookId, page });
  }
  return out;
}

async function findDuplicate(userId, chatId, clientId) {
  if (!clientId) return null;
  const mine = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.chatId, chatId),
        eq(messages.userId, userId),
        eq(messages.role, 'user'),
        eq(messages.clientId, clientId),
      ),
    )
    .get();
  if (!mine) return null;
  const reply = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.chatId, chatId),
        eq(messages.role, 'assistant'),
        gt(messages.createdAt, mine.createdAt),
      ),
    )
    .orderBy(asc(messages.createdAt))
    .get();
  if (!reply) throw new EndpointError('Сообщение уже отправляется, подождите', { code: 'IN_FLIGHT' });
  return { userMessage: messageToApi(mine), assistantMessage: messageToApi(reply), model: reply.model || '' };
}

async function sendMessage(userId, chatId, input) {
  const { chat } = await getChatAccess(userId, chatId);
  const content = String(input.body?.content ?? '').trim();
  const clientId =
    typeof input.body?.client_id === 'string' && input.body.client_id.trim()
      ? input.body.client_id.trim().slice(0, 100)
      : null;
  const variantRaw = Number(input.body?.variant);
  const variant =
    Number.isInteger(variantRaw) && variantRaw >= 1 && variantRaw <= 999 ? variantRaw : null;

  if (!content) throw new EndpointError('Пустое сообщение', { code: 'EMPTY' });
  if (content.length > 12000) {
    throw new EndpointError('Сообщение слишком длинное — сократи его до 12 000 символов', {
      code: 'TOO_LONG',
    });
  }

  const pageImages = parsePageImages(input.body?.page_images);
  const pageRefs = parsePageRefs(input.body?.page_refs).filter(
    (ref) => !pageImages.some((image) => image.book_id === ref.book_id && image.page === ref.page),
  );

  const duplicate = await findDuplicate(userId, chatId, clientId);
  if (duplicate) return duplicate;

  // Один запрос к ИИ на сообщение: ограничиваем и частоту, и общий поток.
  await consumeRate(userId, 'chat', 40, 10 * 60);
  await consumeRate(userId, 'chat-hour', 150, 60 * 60);

  const now = new Date();
  const userRow = {
    id: newId('msg'),
    chatId,
    userId,
    role: 'user',
    content,
    model: '',
    reasoning: '',
    thinkSeconds: 0,
    variant,
    clientId,
    createdAt: now,
  };
  // Объявлено до try: в catch вложения нужно отвязать от неудавшегося сообщения.
  const attachmentIds = Array.isArray(input.body?.attachment_ids)
    ? input.body.attachment_ids.map(String).slice(0, 8)
    : [];
  await db.insert(messages).values(userRow).run();
  if (attachmentIds.length) {
    await linkAttachments(userId, attachmentIds, userRow.id);
  }

  try {
    const recent = await db
      .select()
      .from(messages)
      .where(and(eq(messages.chatId, chatId), eq(messages.userId, userId)))
      .orderBy(desc(messages.createdAt))
      .limit(20)
      .all();
    const history = recent
      .slice()
      .reverse()
      .filter((row) => row.id !== userRow.id)
      .map((row) => ({ role: row.role, content: row.content }));

    // Учебники предмета: названия для подписей к картинкам и указатель параграфов.
    const bookRows = chat.subject ? await listBooks(userId, chat.subject) : [];
    const titles = new Map(bookRows.map((book) => [book.id, book.name]));

    // Фото и PDF, приложенные учеником к этому сообщению.
    const files = await loadAttachments(userId, attachmentIds);
    const attachedImages = [];
    for (const file of files) {
      // PDF шлюз ИИ не читает. Mini App заранее превращает страницы PDF в
      // картинки, а старые PDF-вложения просто пропускаем — без выдуманного ответа.
      if (file.kind === 'pdf') continue;
      if (file.bytes.length > 3 * 1024 * 1024) continue;
      attachedImages.push({
        kind: 'photo',
        name: file.name,
        data_url: `data:${file.mime || 'image/jpeg'};base64,${encodeBase64(file.bytes)}`,
      });
    }

    const pageImageEntries = pageImages.map((image) => ({
      kind: 'page',
      book_id: image.book_id,
      page: image.page,
      book: titles.get(image.book_id) || '',
      data_url: image.data_url,
    }));
    const images = [...attachedImages, ...pageImageEntries].slice(0, MAX_PAGE_IMAGES);

    // Если картинку прислать не удалось — отдаём текст этих страниц (лучше, чем ничего).
    const usedPages = new Set(
      images.filter((image) => image.kind === 'page').map((image) => `${image.book_id}:${image.page}`),
    );
    const textRefs = [
      ...pageRefs,
      ...pageImages
        .filter((image) => !usedPages.has(`${image.book_id}:${image.page}`))
        .map((image) => ({ book_id: image.book_id, page: image.page })),
    ];
    const fallbackTexts = [];
    for (const ref of textRefs.slice(0, 4)) {
      const rows = await pageTexts(ref.book_id, [ref.page]);
      for (const row of rows) {
        fallbackTexts.push({
          page: row.page,
          content: `${titles.get(ref.book_id) ? `«${titles.get(ref.book_id)}», ` : ''}${row.content}`,
        });
      }
    }
    // Указатель «страница → §/№» даёт модели карту всей книги: по нему она
    // понимает, в каком параграфе лежит № 485, даже если картинка ещё не открыта.
    const hintBooks = bookRows.slice(0, 2);
    const hintParts = [];
    for (const book of hintBooks) {
      const indexText = await getIndexText(book.id, 260);
      const paras = book.paragraphs.slice(0, 80).join(', ');
      if (!indexText && !paras) continue;
      hintParts.push(
        [
          `«${book.name}»`,
          paras ? `параграфы: ${paras}` : '',
          indexText ? `указатель страниц:\n${indexText}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }
    const bookHint = hintParts.length
      ? `Учебники предмета (параграфы и номера упражнений по страницам):\n${hintParts.join('\n\n')}`
      : '';

    const llmMessages = buildMessages({
      chat: {
        subject: chat.subject || '',
        paragraphs: parseParagraphs(chat.paragraphs),
        systemPrompt: chat.systemPrompt || '',
      },
      history,
      content,
      images,
      pageTexts: fallbackTexts,
      bookHint,
    });

    const startedAt = Date.now();
    const answer = await askLlm({
      messages: llmMessages,
      maxTokens: 4096,
      vision: images.length > 0,
    });

    const assistantRow = {
      id: newId('msg'),
      chatId,
      userId,
      role: 'assistant',
      content: answer.text,
      model: answer.model,
      reasoning: '',
      thinkSeconds: Math.max(1, Math.round((Date.now() - startedAt) / 1000)),
      variant,
      clientId: null,
      createdAt: new Date(),
    };
    await db.insert(messages).values(assistantRow).run();
    await db.update(chats).set({ updatedAt: new Date() }).where(eq(chats.id, chatId)).run();

    // Ответ по номеру варианта сразу становится «готовым ответом» для класса.
    if (variant && chat.kind === 'kr' && chat.subject) {
      try {
        await publishVariant(userId, { chat_id: chat.id, variant_number: variant });
      } catch {
        /* вариант уже опубликован — это нормально */
      }
    }

    return {
      userMessage: messageToApi(userRow),
      assistantMessage: messageToApi(assistantRow),
      model: answer.model,
    };
  } catch (err) {
    // Неудачный запрос не должен оставлять в чате сообщение без ответа.
    if (attachmentIds.length) {
      await db
        .update(attachments)
        .set({ messageId: null })
        .where(and(eq(attachments.userId, userId), eq(attachments.messageId, userRow.id)))
        .run();
    }
    await db.delete(messages).where(eq(messages.id, userRow.id)).run();
    throw err;
  }
}

function splitPath(raw) {
  const [pathname, query = ''] = String(raw || '/').split('?');
  const params = {};
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const [key, value = ''] = pair.split('=');
    params[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' '));
  }
  return { pathname: pathname.replace(/\/+$/, '') || '/', params };
}

export default async function (input, ctx) {
  try {
    return await handle(input, ctx);
  } catch (err) {
    if (err instanceof EndpointError) throw err;
    // Внутренний текст ошибки не отдаём клиенту: в нём бывают детали базы и путей.
    // Он остаётся в логах платформы под случайным номером запроса.
    const trace = randomId('err').slice(-25);
    console.error(`[rpc ${trace}]`, err?.stack || err);
    throw new EndpointError('Не получилось выполнить запрос. Попробуй ещё раз', {
      code: 'INTERNAL',
      trace,
    });
  }
}

async function handle(input, ctx) {
  const tg = telegramUser(ctx);
  const userId = tg.id;
  const user = await ensureUser(tg);
  const method = String(input?.method || 'GET').toUpperCase();
  const { pathname, params } = splitPath(input?.path || '/');
  const body = input?.body && typeof input.body === 'object' ? input.body : {};
  const rate = (action, limit, windowSeconds) =>
    consumeRate(userId, action, limit, windowSeconds);

  if (pathname === '/me') {
    if (method === 'DELETE') return deleteAccount(userId);
    if (method === 'PATCH') {
      const name = String(body.display_name ?? '').trim().slice(0, 60);
      if (!name) throw new EndpointError('Имя не может быть пустым', { code: 'EMPTY_NAME' });
      await db.update(users).set({ name }).where(eq(users.tgId, userId)).run();
      return { profile: { id: String(userId), display_name: name, created_at: iso(user.createdAt) } };
    }
    // Открытие приложения — удобный момент разбудить прокси после сна Render.
    // Не ждём: открытие не должно зависеть от внешнего сервиса.
    void warmAiProxy().catch(() => undefined);
    const prefs = await ensureSettings(userId);
    const llmReady = Boolean(await getServiceKey());
    const profile = await learnerFor(userId);
    return {
      user: { id: String(userId), email: `tg-${userId}@telegram.invalid` },
      profile: {
        id: String(userId),
        display_name: user.name,
        created_at: iso(user.createdAt),
        // Как на сайте: знакомство пройдено, только когда профиль заполнен и есть согласие.
        onboarding_complete: Boolean(profile?.completed),
      },
      settings: publicSettings(prefs, llmReady),
    };
  }

  if (pathname === '/settings') {
    if (method === 'PATCH') {
      const prefs = await patchSettings(userId, body);
      return { settings: publicSettings(prefs, Boolean(await getServiceKey())) };
    }
    const prefs = await ensureSettings(userId);
    return { settings: publicSettings(prefs, Boolean(await getServiceKey())) };
  }

  if (pathname === '/stats') {
    const rows = await listBooks(userId);
    return { textbooks: rows.length };
  }

  if (pathname === '/learning/profile') {
    if (method === 'PATCH') return { profile: await saveProfile(userId, body) };
    return { profile: profileToApi(await learnerFor(userId)) };
  }

  if (pathname === '/learning/complete' && method === 'POST') {
    return completeOnboarding(userId, body);
  }

  if (pathname === '/learning/class') {
    if (method === 'POST') {
      // Код приглашения угадывать нельзя: даже с 18 символами ставим лимит.
      if (body.invite) await rate('join', 12, 10 * 60);
      return createClass(userId, body);
    }
    if (method === 'DELETE') return leaveClass(userId);
    return getClassData(userId);
  }

  if (pathname === '/learning/class/invite') {
    if (method === 'POST') return resetInvite(userId);
    return getInvite(userId);
  }

  // В Telegram витрины изданий нет: класс видит учебники, которые загрузили ученики.
  if (pathname === '/learning/catalog' || pathname === '/learning/catalog/subjects') {
    if (pathname.endsWith('/subjects')) return { subjects: [] };
    return { books: (await getClassData(userId)).books };
  }

  /* Каталог готовых учебников: PDF в Hugging Face, индекс уже построен. */
  if (pathname === '/catalog/subjects') {
    return { subjects: await catalogSubjects(params.grade || 0) };
  }
  if (pathname === '/catalog') {
    return listCatalog(userId, {
      grade: params.grade || 0,
      subject: params.subject || '',
      q: params.q || '',
      limit: params.limit || 300,
    });
  }
  if (pathname === '/catalog/selected') {
    return { books: await selectedCatalogList(userId) };
  }
  const catalogSelectMatch = pathname.match(/^\/catalog\/([^/]+)\/select$/);
  if (catalogSelectMatch && method === 'POST') {
    return selectCatalogBook(userId, catalogSelectMatch[1], body?.selected !== false);
  }

  if (pathname === '/materials/formats') {
    if (method === 'POST') return { format: await createFormat(userId, body) };
    return { formats: await listFormats(userId, params.subject) };
  }

  if (pathname === '/materials/formats/preview' && method === 'POST') {
    await rate('vision', 20, 60 * 60);
    await rate('preview', 10, 10 * 60);
    return previewFormat(userId, body);
  }

  if (pathname === '/materials/formats/fix-drawing' && method === 'POST') {
    await rate('vision', 20, 60 * 60);
    return fixDrawing(userId, body);
  }

  const formatVersionMatch = pathname.match(/^\/materials\/formats\/([^/]+)\/history\/([^/]+)$/);
  if (formatVersionMatch && method === 'GET') {
    return formatVersion(userId, formatVersionMatch[1], formatVersionMatch[2]);
  }

  const formatHistoryMatch = pathname.match(/^\/materials\/formats\/([^/]+)\/history$/);
  if (formatHistoryMatch && method === 'GET') {
    return formatHistory(userId, formatHistoryMatch[1]);
  }

  const formatMatch = pathname.match(/^\/materials\/formats\/([^/]+)$/);
  if (formatMatch) {
    if (method === 'PATCH') return { format: await updateFormat(userId, formatMatch[1], body) };
    if (method === 'DELETE') return deleteFormat(userId, formatMatch[1]);
    return { format: await getFormat(userId, formatMatch[1]) };
  }

  // На tgcloud отдельного файлового хранилища нет: фото живут в запросах.
  if (pathname === '/materials/storage/remove' && method === 'POST') {
    return { ok: true };
  }

  if (pathname === '/variants') {
    if (method === 'POST') return publishVariant(userId, body);
    return { variants: await listVariants(userId, String(params.subject || '').trim()) };
  }

  const variantMatch = pathname.match(/^\/variants\/([^/]+)$/);
  if (variantMatch && method === 'GET') {
    return { variant: await getVariant(userId, variantMatch[1]) };
  }

  if (pathname === '/lessons') {
    if (method === 'POST') return { lesson: await createLesson(userId, body) };
    return { lessons: await listLessons(userId) };
  }

  const lessonGenMatch = pathname.match(/^\/lessons\/([^/]+)\/generate$/);
  if (lessonGenMatch && method === 'POST') {
    await rate('llm', 30, 10 * 60);
    return generateLesson(userId, lessonGenMatch[1]);
  }

  const lessonAskMatch = pathname.match(/^\/lessons\/([^/]+)\/ask$/);
  if (lessonAskMatch && method === 'POST') {
    await rate('llm', 30, 10 * 60);
    return askLesson(userId, lessonAskMatch[1], body);
  }

  const lessonCheckMatch = pathname.match(/^\/lessons\/([^/]+)\/check$/);
  if (lessonCheckMatch && method === 'POST') {
    await rate('llm', 30, 10 * 60);
    return checkLesson(userId, lessonCheckMatch[1], body);
  }

  const lessonMatch = pathname.match(/^\/lessons\/([^/]+)$/);
  if (lessonMatch) {
    if (method === 'PATCH') return saveLessonCards(userId, lessonMatch[1], body);
    if (method === 'DELETE') return deleteLesson(userId, lessonMatch[1]);
    return { lesson: await getLesson(userId, lessonMatch[1]) };
  }

  if (pathname === '/materials/textbooks') {
    return { textbooks: await listBooks(userId, params.subject) };
  }

  if (pathname === '/materials/textbooks/prepare' && method === 'POST') {
    await rate('book', 20, 60 * 60);
    return prepareBook(userId, body);
  }

  if (pathname === '/materials/textbooks/reindex' && method === 'POST') {
    return reindexParagraphs(userId);
  }

  const bookPartMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/part$/);
  if (bookPartMatch && method === 'POST') {
    await rate('upload', 300, 60 * 60);
    return addPart(userId, bookPartMatch[1], body);
  }

  const bookPartFileMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/part-file$/);
  if (bookPartFileMatch && method === 'POST') {
    await rate('upload', 300, 60 * 60);
    return addPartFile(userId, bookPartFileMatch[1], body);
  }

  const bookPartGetMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/part\/get$/);
  if (bookPartGetMatch && method === 'POST') {
    return getPart(userId, bookPartGetMatch[1], body);
  }

  const bookPartsMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/parts$/);
  if (bookPartsMatch) {
    return getPartsMeta(userId, bookPartsMatch[1]);
  }

  const bookPagesMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/pages$/);
  if (bookPagesMatch && method === 'POST') {
    await rate('upload', 1200, 60 * 60);
    return addPages(userId, bookPagesMatch[1], body);
  }

  const bookFinishMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/finish$/);
  if (bookFinishMatch && method === 'POST') {
    return finishBook(userId, bookFinishMatch[1], body);
  }

  const bookFailMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/fail$/);
  if (bookFailMatch && method === 'POST') {
    return failBook(userId, bookFailMatch[1], body);
  }

  const bookIndexMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/index$/);
  if (bookIndexMatch && method === 'POST') {
    await getBookRow(userId, bookIndexMatch[1]);
    await rate('vision', 300, 60 * 60);
    return indexVisionChunk(userId, bookIndexMatch[1], body);
  }

  const bookTocMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/toc$/);
  if (bookTocMatch && method === 'POST') {
    return tocBook(userId, bookTocMatch[1], body);
  }

  const bookRescanMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/rescan$/);
  if (bookRescanMatch && method === 'POST') {
    return rescanBook(userId, bookRescanMatch[1]);
  }

  const bookQueueMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)\/queue$/);
  if (bookQueueMatch && method === 'POST') {
    return queueBook(userId, bookQueueMatch[1]);
  }

  const bookMatch = pathname.match(/^\/materials\/textbooks\/([^/]+)$/);
  if (bookMatch && method === 'GET') {
    return { book: bookToApi(await getBookRow(userId, bookMatch[1])) };
  }
  if (bookMatch && method === 'DELETE') {
    return removeBook(userId, bookMatch[1]);
  }

  if (pathname === '/materials/scan-status') {
    const rows = await listBooks(userId);
    const now = Date.now();
    const scans = rows
      .filter((book) => book.index_state !== 'ready')
      .map((book) => {
        // Загрузку ведёт телефон: если он закрылся, «идёт скан» превращается в
        // «прервано», иначе список врёт бесконечным «сканирую».
        const touched = Date.parse(book.updated_at || book.created_at || '') || 0;
        const stale = now - touched > 3 * 60 * 1000;
        // Облачный воркер обновляет книгу на каждой пачке страниц. Если он
        // замолчал надолго, честнее предложить ↻, чем показывать вечный скан.
        const cloudStale = book.index_state === 'scanning' && now - touched > 45 * 60 * 1000;
        const failed =
          book.index_state === 'failed' ||
          (book.index_state === 'uploading' && stale) ||
          cloudStale;
        const done = Math.max(book.text_pages || 0, book.index_cursor || 0);
        return {
          id: book.id,
          subject: book.subject,
          name: book.name,
          state: failed ? 'failed' : 'scanning',
          stage: done > 0 ? 'index' : 'pages',
          pagesDone: done,
          pageCount: book.page_count,
          error: failed
            ? book.index_error ||
              (cloudStale
                ? 'разметка прервалась — нажми ↻'
                : book.index_cursor
                  ? 'индекс неполный — нажми ↻'
                  : 'загрузка прервалась')
            : '',
        };
      });
    return { scans, queue: null };
  }

  if (pathname === '/books/locate' && method === 'POST') {
    await rate('book', 120, 10 * 60);
    return locatePages(userId, body);
  }

  if (pathname === '/materials/attachments' && method === 'POST') {
    await rate('upload', 60, 10 * 60);
    return createAttachments(userId, input.body);
  }

  if (pathname === '/materials/attachments/file' && method === 'POST') {
    await rate('upload', 60, 10 * 60);
    return createAttachmentFiles(userId, input.body);
  }

  if (pathname === '/materials/attachments' && method === 'GET') {
    return { attachments: await listAttachments(userId, params.chat_id || '') };
  }

  const attachMatch = pathname.match(/^\/materials\/attachments\/([^/]+)$/);
  if (attachMatch && method === 'DELETE') {
    return deleteAttachment(userId, attachMatch[1]);
  }

  if (pathname === '/chats') {
    if (method === 'POST') return { chat: await createChat(userId, body) };
    return { chats: await listChats(userId, params.kind) };
  }

  const chatMatch = pathname.match(/^\/chats\/([^/]+)$/);
  if (chatMatch) {
    const id = chatMatch[1];
    if (method === 'PATCH') return updateChat(userId, id, body);
    if (method === 'DELETE') return deleteChat(userId, id);
    return getChat(userId, id);
  }

  const messagesMatch = pathname.match(/^\/chats\/([^/]+)\/messages$/);
  if (messagesMatch && method === 'POST') {
    return sendMessage(userId, messagesMatch[1], input);
  }

  if (/^\/chats\/[^/]+\/sources$/.test(pathname) && method === 'POST') {
    return { sources: [] };
  }

  throw new EndpointError('Этот раздел ещё переезжает в Telegram', { code: 'NOT_PORTED' });
}
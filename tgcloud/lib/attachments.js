import { api, EndpointError, InputFile, db } from 'sdk';
import { and, asc, eq, inArray } from 'sdk/db';
import { attachments } from '../schema.js';
import { decodeBase64 } from './books.js';
import { randomId } from './security.js';

/* Фото задания и PDF-вложения к чату.
   Байты лежат в Telegram (file_id), в базе только запись о файле — так же,
   как учебники. В запрос к ИИ картинка уходит целиком: модель видит условие. */

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

const newId = () => randomId('att');

export function attachmentToApi(row) {
  return {
    id: row.id,
    chat_id: row.chatId ?? null,
    message_id: row.messageId ?? null,
    name: row.name || 'файл',
    mime: row.mime || '',
    kind: row.kind || 'image',
    storage_path: row.storagePath || '',
    derived_from: row.derivedFrom ?? null,
    page: row.page ?? null,
    created_at: row.createdAt ? new Date(row.createdAt).toISOString() : '',
  };
}

function normaliseKind(kind) {
  return kind === 'pdf' ? 'pdf' : kind === 'file' ? 'file' : 'image';
}

/** rows — массив из клиента: имя, mime, kind, data_url (base64), chat_id. */
export async function createAttachments(userId, rows) {
  const list = Array.isArray(rows) ? rows.slice(0, 8) : [];
  if (!list.length) throw new EndpointError('Нет файлов', { code: 'EMPTY' });

  const out = [];
  let total = 0;
  for (const item of list) {
    const bytes = decodeBase64(item?.data_url || item?.data || '');
    if (!bytes.length) continue;
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new EndpointError('Файл больше 8 МБ — сожми или пришли фото', { code: 'FILE_TOO_BIG' });
    }
    total += bytes.length;
    if (total > MAX_TOTAL_BYTES) {
      throw new EndpointError('Слишком много файлов за раз — пришли меньше', { code: 'FILES_TOO_BIG' });
    }
    const name = String(item?.name || 'файл').slice(0, 120);
    const mime = String(item?.mime || 'application/octet-stream').slice(0, 100);
    const kind = normaliseKind(item?.kind);

    let sent;
    try {
      sent = await api.sendDocument({
        chat_id: String(userId),
        document: new InputFile(bytes, name, { type: mime }),
        disable_notification: true,
      });
    } catch (err) {
      const description = String(err?.description || err?.message || '');
      if (/chat not found|bot was blocked/i.test(description)) {
        throw new EndpointError('Открой чат с ботом и нажми /start', { code: 'BOT_CHAT' });
      }
      throw new EndpointError(`Telegram не принял файл: ${description.slice(0, 100)}`, {
        code: 'UPLOAD_FAILED',
      });
    }
    const fileId = sent?.document?.file_id;
    if (!fileId) throw new EndpointError('Telegram не принял файл', { code: 'NO_FILE_ID' });
    try {
      await api.deleteMessage({ chat_id: String(userId), message_id: sent.message_id });
    } catch {
      /* сообщение не удалилось — не критично */
    }

    const row = {
      id: newId(),
      userId,
      chatId: item?.chat_id ? String(item.chat_id) : null,
      messageId: null,
      name,
      mime,
      kind,
      storagePath: fileId,
      page: Number.isFinite(Number(item?.page)) ? Number(item.page) : null,
      derivedFrom: item?.derived_from ? String(item.derived_from) : null,
      createdAt: new Date(),
    };
    await db.insert(attachments).values(row).run();
    out.push(attachmentToApi(row));
  }

  return { attachments: out };
}

/** Готовое вложение из сообщения бота: file_id уже в Telegram, байты не гоняем. */
export async function createAttachmentFiles(userId, rows) {
  const list = Array.isArray(rows) ? rows.slice(0, 8) : [];
  if (!list.length) throw new EndpointError('Нет файлов', { code: 'EMPTY' });

  const out = [];
  for (const item of list) {
    const fileId = String(item?.file_id || '').slice(0, 400);
    if (!fileId) continue;
    const name = String(item?.name || 'файл').slice(0, 120);
    const mime = String(item?.mime || 'application/octet-stream').slice(0, 100);
    const kind = normaliseKind(item?.kind);
    const row = {
      id: newId(),
      userId,
      chatId: item?.chat_id ? String(item.chat_id) : null,
      messageId: null,
      name,
      mime,
      kind,
      storagePath: fileId,
      page: Number.isFinite(Number(item?.page)) ? Number(item.page) : null,
      derivedFrom: item?.derived_from ? String(item.derived_from) : null,
      createdAt: new Date(),
    };
    await db.insert(attachments).values(row).run();
    out.push(attachmentToApi(row));
  }

  return { attachments: out };
}

export async function listAttachments(userId, chatId) {
  const rows = await db
    .select()
    .from(attachments)
    .where(and(eq(attachments.userId, userId), eq(attachments.chatId, chatId)))
    .orderBy(asc(attachments.createdAt))
    .all();
  return rows.map(attachmentToApi);
}

export async function deleteAttachment(userId, id) {
  await db.delete(attachments).where(and(eq(attachments.id, id), eq(attachments.userId, userId))).run();
  return { ok: true };
}

/** Файлы, приложенные к сообщению: читаем байты из Telegram. */
export async function loadAttachments(userId, ids) {
  const list = Array.isArray(ids) ? ids.map(String).filter(Boolean).slice(0, 8) : [];
  if (!list.length) return [];
  const rows = await db
    .select()
    .from(attachments)
    .where(and(eq(attachments.userId, userId), inArray(attachments.id, list)))
    .all();

  const out = [];
  for (const row of rows) {
    try {
      const bytes = await api.getFileContent(row.storagePath);
      out.push({
        id: row.id,
        kind: row.kind || 'image',
        mime: row.mime || 'application/octet-stream',
        name: row.name || 'файл',
        bytes,
      });
    } catch (err) {
      console.error(`[attach] ${row.id}: ${String(err?.message || err).slice(0, 120)}`);
    }
  }
  return out;
}

export async function linkAttachments(userId, ids, messageId) {
  const list = Array.isArray(ids) ? ids.map(String).filter(Boolean).slice(0, 12) : [];
  if (!list.length) return;
  await db
    .update(attachments)
    .set({ messageId })
    .where(and(eq(attachments.userId, userId), inArray(attachments.id, list)))
    .run();
}
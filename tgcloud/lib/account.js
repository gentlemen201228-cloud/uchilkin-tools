import { db, EndpointError } from 'sdk';
import { eq } from 'sdk/db';
import { users, settings } from '../schema.js';
import { DEFAULT_LLM_BASE } from './config.js';

export function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function displayName(tg) {
  const full = [tg.first_name, tg.last_name]
    .map((part) => (part || '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 60)
    .trim();
  return full || (tg.username ? `@${tg.username}` : 'Ученик');
}

export async function ensureUser(tg) {
  let user = await db.select().from(users).where(eq(users.tgId, tg.id)).get();
  if (!user) {
    await db
      .insert(users)
      .values({ tgId: tg.id, name: displayName(tg), username: tg.username || null })
      .run();
    user = await db.select().from(users).where(eq(users.tgId, tg.id)).get();
  }
  return user;
}

export async function ensureSettings(userId) {
  let prefs = await db.select().from(settings).where(eq(settings.userId, userId)).get();
  if (!prefs) {
    await db.insert(settings).values({ userId }).run();
    prefs = await db.select().from(settings).where(eq(settings.userId, userId)).get();
  }
  return prefs;
}

/** Настройки в форме, которую ждёт клиент «Училкина». Ключ ИИ в базе не живёт. */
export function publicSettings(prefs, llmReady = false) {
  return {
    user_id: String(prefs.userId),
    api_token: '',
    api_base: prefs.apiBase || DEFAULT_LLM_BASE,
    model: prefs.model || '',
    theme: prefs.theme === 'dark' ? 'dark' : 'light',
    notifications: Boolean(prefs.notifications),
    default_subject: prefs.defaultSubject || '',
    llm_ready: Boolean(llmReady),
    updated_at: iso(prefs.updatedAt) || new Date().toISOString(),
  };
}

/** Общая проверка: платформа уже проверила initData, берём пользователя оттуда. */
export function telegramUser(ctx) {
  const tg = ctx?.initData?.user;
  if (!tg?.id) throw new EndpointError('Нет данных Telegram', { code: 'NO_USER' });
  return tg;
}

/** Применяет разрешённые поля настроек. api_token намеренно игнорируется. */
export async function patchSettings(userId, patch = {}) {
  const next = {};
  if (typeof patch.api_base === 'string' && patch.api_base.trim()) next.apiBase = patch.api_base.trim();
  if (typeof patch.model === 'string') next.model = patch.model.trim();
  if (patch.theme === 'light' || patch.theme === 'dark') next.theme = patch.theme;
  if (typeof patch.notifications === 'boolean') next.notifications = patch.notifications;
  if (typeof patch.default_subject === 'string') next.defaultSubject = patch.default_subject.slice(0, 80);
  if (!Object.keys(next).length) return ensureSettings(userId);
  next.updatedAt = new Date();
  await db.update(settings).set(next).where(eq(settings.userId, userId)).run();
  return ensureSettings(userId);
}
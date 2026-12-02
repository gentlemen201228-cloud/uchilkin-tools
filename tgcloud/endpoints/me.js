import { db, EndpointError } from 'sdk';
import { eq } from 'sdk/db';
import { users, settings } from '../schema.js';
import { getServiceKey } from '../lib/service.js';

/* GET /api/me: платформа уже проверила initData, поэтому ctx.initData.user —
   это настоящий пользователь Telegram. Пароль и токены не нужны. */

function displayName(tg) {
  const full = [tg.first_name, tg.last_name]
    .map((part) => (part || '').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, 60)
    .trim();
  return full || (tg.username ? `@${tg.username}` : 'Ученик');
}

async function ensureUser(tg) {
  let user = await db.select().from(users).where(eq(users.tgId, tg.id)).get();
  if (!user) {
    const name = displayName(tg);
    await db
      .insert(users)
      .values({ tgId: tg.id, name, username: tg.username || null })
      .run();
    user = await db.select().from(users).where(eq(users.tgId, tg.id)).get();
  }
  return user;
}

async function ensureSettings(userId) {
  let prefs = await db.select().from(settings).where(eq(settings.userId, userId)).get();
  if (!prefs) {
    await db.insert(settings).values({ userId }).run();
    prefs = await db.select().from(settings).where(eq(settings.userId, userId)).get();
  }
  return prefs;
}

/** Настройки в форме, которую ждёт клиент «Училкина». */
function publicSettings(prefs, llmReady = false) {
  return {
    user_id: String(prefs.userId),
    api_token: '',
    api_base: prefs.apiBase || 'https://api.reformboss.com/v1',
    model: prefs.model || '',
    theme: prefs.theme || 'light',
    notifications: Boolean(prefs.notifications),
    default_subject: prefs.defaultSubject || '',
    llm_ready: Boolean(llmReady),
    updated_at: prefs.updatedAt instanceof Date ? prefs.updatedAt.toISOString() : new Date().toISOString(),
  };
}

export default async function (input, ctx) {
  const tg = ctx.initData?.user;
  if (!tg?.id) throw new EndpointError('Нет данных Telegram', { code: 'NO_USER' });

  const user = await ensureUser(tg);
  let prefs = await ensureSettings(tg.id);

  if (input?.display_name) {
    const name = String(input.display_name).trim().slice(0, 60);
    if (name && name !== user.name) {
      await db.update(users).set({ name }).where(eq(users.tgId, tg.id)).run();
      user.name = name;
    }
  }

  if (input?.settings && typeof input.settings === 'object') {
    const patch = input.settings;
    const next = {};
    if (typeof patch.api_base === 'string') next.apiBase = patch.api_base.trim();
    if (typeof patch.model === 'string') next.model = patch.model.trim();
    if (patch.theme === 'light' || patch.theme === 'dark') next.theme = patch.theme;
    if (typeof patch.notifications === 'boolean') next.notifications = patch.notifications;
    if (typeof patch.default_subject === 'string') next.defaultSubject = patch.default_subject.slice(0, 80);
    if (Object.keys(next).length) {
      next.updatedAt = new Date();
      await db.update(settings).set(next).where(eq(settings.userId, tg.id)).run();
      prefs = await db.select().from(settings).where(eq(settings.userId, tg.id)).get();
    }
  }

  return {
    user: { id: String(tg.id), email: `tg-${tg.id}@telegram.invalid` },
    profile: {
      id: String(tg.id),
      display_name: user.name,
      created_at: user.createdAt instanceof Date ? user.createdAt.toISOString() : null,
      onboarding_complete: Boolean(prefs.onboardingComplete),
    },
    settings: publicSettings(prefs, Boolean(await getServiceKey())),
  };
}
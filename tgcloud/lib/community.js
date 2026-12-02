import { EndpointError, db } from 'sdk';
import { and, asc, desc, eq, inArray, isNull, or } from 'sdk/db';
import {
  books,
  catalogBooks,
  chats,
  classInvites,
  classMaterials,
  formats,
  formatVersions,
  learnerProfiles,
  messages,
  schoolClasses,
  settings,
  userCatalog,
  users,
  variants,
} from '../schema.js';
import { iso } from './account.js';
import { askLlm } from './llm.js';
import { randomId } from './security.js';

/* Класс, профиль ученика и общие материалы.
   На tgcloud аккаунт — это Telegram: пароль не нужен, имя спрашиваем один раз
   при первом запуске. Класс живёт в базе, приглашение — случайный код. */

export const newId = randomId;

function randomCode() {
  const bytes = new Uint8Array(18);
  const c = typeof crypto !== 'undefined' ? crypto : null;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

const text = (value, max) => String(value ?? '').trim().slice(0, max);

export async function learnerFor(userId) {
  return db.select().from(learnerProfiles).where(eq(learnerProfiles.userId, userId)).get();
}

export function profileToApi(row) {
  if (!row) return null;
  return {
    user_id: String(row.userId),
    first_name: row.firstName || '',
    last_name: row.lastName || '',
    school: row.school || '',
    grade: Number(row.grade || 0),
    letter: row.letter || '',
    class_id: row.classId || null,
    show_name: Boolean(row.showName),
    completed: row.completed ? 1 : 0,
  };
}

/** Профиль: имя, класс и буква. Школа — необязательна. */
export async function saveProfile(userId, body = {}) {
  const first = text(body.first_name, 60);
  const last = text(body.last_name, 60);
  const school = text(body.school, 180);
  const grade = Number(body.grade);
  const letter = text(body.letter, 1).toUpperCase();
  if (!first) throw new EndpointError('Напиши своё имя', { code: 'EMPTY_NAME' });
  if (!Number.isInteger(grade) || grade < 1 || grade > 11) {
    throw new EndpointError('Класс — число от 1 до 11', { code: 'BAD_GRADE' });
  }
  if (!/^[А-ЯЁA-Z]$/.test(letter)) {
    throw new EndpointError('Буква класса — одна русская буква', { code: 'BAD_LETTER' });
  }
  const showName = Boolean(body.show_name);
  const old = await learnerFor(userId);
  const now = new Date();

  await db
    .insert(learnerProfiles)
    .values({
      userId,
      firstName: first,
      lastName: last,
      school,
      grade,
      letter,
      classId: old?.classId ?? null,
      showName,
      completed: old?.completed ?? false,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: learnerProfiles.userId,
      set: { firstName: first, lastName: last, school, grade, letter, showName, updatedAt: now },
    })
    .run();

  await db
    .update(users)
    .set({ name: `${first} ${last}`.trim() })
    .where(eq(users.tgId, userId))
    .run();

  // Создатель класса меняет номер/букву — класс едет за профилем.
  if (old?.classId && (school !== (old.school || '') || grade !== old.grade || letter !== old.letter)) {
    const cls = await db.select().from(schoolClasses).where(eq(schoolClasses.id, old.classId)).get();
    if (cls?.ownerId === userId) {
      await db
        .update(schoolClasses)
        .set({ school, grade, letter })
        .where(eq(schoolClasses.id, cls.id))
        .run();
    }
  }

  return profileToApi(await learnerFor(userId));
}

/** Согласие на обработку данных — последний шаг знакомства. */
export async function completeOnboarding(userId, body = {}) {
  if (!body.privacy_ack) throw new EndpointError('Отметь согласие на обработку данных', { code: 'NO_ACK' });
  const profile = await learnerFor(userId);
  if (!profile) throw new EndpointError('Сначала заполни имя и класс', { code: 'NO_PROFILE' });
  await db
    .update(learnerProfiles)
    .set({ completed: true, updatedAt: new Date() })
    .where(eq(learnerProfiles.userId, userId))
    .run();
  await db
    .insert(settings)
    .values({ userId, onboardingComplete: true })
    .onConflictDoUpdate({ target: settings.userId, set: { onboardingComplete: true } })
    .run();
  return { ok: true };
}

async function classRow(classId) {
  if (!classId) return null;
  return db.select().from(schoolClasses).where(eq(schoolClasses.id, classId)).get();
}

/** Все свои материалы становятся общими для класса — иначе одноклассники их не увидят. */
async function shareOwnMaterials(userId, classId) {
  if (!classId) return;
  const ownBooks = await db
    .select({ id: books.id })
    .from(books)
    .where(eq(books.userId, userId))
    .all();
  const ownFormats = await db
    .select({ id: formats.id })
    .from(formats)
    .where(eq(formats.userId, userId))
    .all();
  for (const row of ownBooks) await insertClassMaterial(classId, 'textbook', row.id);
  for (const row of ownFormats) await insertClassMaterial(classId, 'format', row.id);
}

async function insertClassMaterial(classId, kind, materialId) {
  await db
    .insert(classMaterials)
    .values({ id: `${classId}_${kind}_${materialId}`, classId, kind, materialId })
    .onConflictDoNothing()
    .run();
}

/** Новый учебник/оформление сразу виден классу. */
export async function shareMaterial(userId, kind, materialId) {
  const profile = await learnerFor(userId);
  if (profile?.classId) await insertClassMaterial(profile.classId, kind, materialId);
}

/** Идентификаторы материалов класса (для списков и проверки доступа). */
async function classMaterialIds(classId, kind) {
  if (!classId) return [];
  const rows = await db
    .select({ materialId: classMaterials.materialId })
    .from(classMaterials)
    .where(and(eq(classMaterials.classId, classId), eq(classMaterials.kind, kind)))
    .all();
  return rows.map((row) => row.materialId);
}

/** Читать можно своё или общее в классе. */
export async function canReadMaterial(userId, kind, materialId) {
  if (!materialId) return false;
  const profile = await learnerFor(userId);
  if (!profile?.classId) return false;
  const ids = await classMaterialIds(profile.classId, kind);
  return ids.includes(materialId);
}

export async function classBooks(userId, subject) {
  const profile = await learnerFor(userId);
  const ids = await classMaterialIds(profile?.classId, 'textbook');
  if (!ids.length) return [];
  const rows = await db.select().from(books).where(inArray(books.id, ids)).all();
  const list = subject ? rows.filter((row) => row.subject === subject) : rows;
  return list
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
    .map((row) => ({
      id: row.id,
      subject: row.subject,
      title: row.title,
      authors: row.author || '',
      cover_url: '',
      has_content: 1,
      content_pages: Number(row.pageCount || 0),
      content_indexed: Number(row.textPages || 0) > 0 ? 1 : 0,
      index_state: row.indexState || '',
      user_id: String(row.userId),
    }));
}

/** Видимые учебники: свои + книги класса + выбранные книги каталога. */
export async function visibleBooks(userId, subject) {
  const profile = await learnerFor(userId);
  const ids = await classMaterialIds(profile?.classId, 'textbook');
  const picked = await db
    .select({ catalogId: userCatalog.catalogId })
    .from(userCatalog)
    .where(eq(userCatalog.userId, userId))
    .all();
  const catalogIds = picked.length
    ? (
        await db
          .select({ bookId: catalogBooks.bookId })
          .from(catalogBooks)
          .where(
            inArray(
              catalogBooks.id,
              picked.map((row) => row.catalogId),
            ),
          )
          .all()
      )
        .map((row) => row.bookId)
        .filter(Boolean)
    : [];
  const own = or(
    eq(books.userId, userId),
    ids.length ? inArray(books.id, ids) : eq(books.id, ''),
    catalogIds.length ? inArray(books.id, catalogIds) : eq(books.id, ''),
  );
  const where = subject ? and(own, eq(books.subject, subject)) : own;
  return db.select().from(books).where(where).orderBy(desc(books.createdAt)).all();
}

/** Видимое оформление: своё + класса. */
export async function visibleFormats(userId, subject) {
  const profile = await learnerFor(userId);
  const ids = await classMaterialIds(profile?.classId, 'format');
  const where = subject
    ? and(or(eq(formats.userId, userId), ids.length ? inArray(formats.id, ids) : eq(formats.id, '')), eq(formats.subject, subject))
    : or(eq(formats.userId, userId), ids.length ? inArray(formats.id, ids) : eq(formats.id, ''));
  return db.select().from(formats).where(where).orderBy(desc(formats.createdAt)).all();
}

export async function getClassData(userId) {
  const profile = await learnerFor(userId);
  if (!profile?.classId) return { classroom: null, members: [], books: [] };
  const cls = await classRow(profile.classId);
  if (!cls) return { classroom: null, members: [], books: [] };
  const members = await db
    .select({ firstName: learnerProfiles.firstName, lastName: learnerProfiles.lastName })
    .from(learnerProfiles)
    .where(and(eq(learnerProfiles.classId, cls.id), eq(learnerProfiles.showName, true)))
    .orderBy(asc(learnerProfiles.firstName))
    .all();
  return {
    classroom: {
      id: cls.id,
      school: cls.school || '',
      grade: Number(cls.grade || 0),
      letter: cls.letter || '',
      owner_id: String(cls.ownerId),
    },
    members: members.map((row) => ({ first_name: row.firstName || '', last_name: row.lastName || '' })),
    books: await classBooks(userId),
  };
}

export async function createClass(userId, body = {}) {
  const profile = await learnerFor(userId);
  if (!profile) throw new EndpointError('Сначала заполни имя и класс', { code: 'NO_PROFILE' });
  if (profile.classId) throw new EndpointError('Ты уже в классе', { code: 'ALREADY_IN_CLASS' });

  const code = text(body.invite, 200);
  let cls;
  if (code) {
    const invite = await db.select().from(classInvites).where(eq(classInvites.secret, code)).get();
    cls = invite ? await classRow(invite.classId) : null;
    if (!cls) {
      throw new EndpointError('Приглашение не найдено. Проверь код у одноклассника.', {
        code: 'NO_INVITE',
      });
    }
    // Код приглашения сам определяет класс — метаданные не угадываем.
    await db
      .update(learnerProfiles)
      .set({ school: cls.school || '', grade: cls.grade, letter: cls.letter, updatedAt: new Date() })
      .where(eq(learnerProfiles.userId, userId))
      .run();
  } else {
    const id = newId('cls');
    const invite = randomCode();
    await db
      .insert(schoolClasses)
      .values({
        id,
        school: profile.school || '',
        grade: profile.grade,
        letter: profile.letter,
        ownerId: userId,
      })
      .run();
    await db.insert(classInvites).values({ classId: id, secret: invite }).run();
    cls = { id };
    return createClassResult(userId, cls, invite);
  }

  await db
    .update(learnerProfiles)
    .set({ classId: cls.id, updatedAt: new Date() })
    .where(eq(learnerProfiles.userId, userId))
    .run();
  await shareOwnMaterials(userId, cls.id);
  const invite = await db.select().from(classInvites).where(eq(classInvites.classId, cls.id)).get();
  return { id: cls.id, invite: invite?.secret || undefined };
}

async function createClassResult(userId, cls, invite) {
  await db
    .update(learnerProfiles)
    .set({ classId: cls.id, updatedAt: new Date() })
    .where(eq(learnerProfiles.userId, userId))
    .run();
  await shareOwnMaterials(userId, cls.id);
  return { id: cls.id, invite };
}

/** Выход из класса: личные книги и оформления перестают быть общими. */
async function unshareOwnMaterials(userId, classId) {
  if (!classId) return;
  const ownBooks = await db
    .select({ id: books.id })
    .from(books)
    .where(eq(books.userId, userId))
    .all();
  const ownFormats = await db
    .select({ id: formats.id })
    .from(formats)
    .where(eq(formats.userId, userId))
    .all();
  for (const row of ownBooks) {
    await db
      .delete(classMaterials)
      .where(
        and(
          eq(classMaterials.classId, classId),
          eq(classMaterials.kind, 'textbook'),
          eq(classMaterials.materialId, row.id),
        ),
      )
      .run();
  }
  for (const row of ownFormats) {
    await db
      .delete(classMaterials)
      .where(
        and(
          eq(classMaterials.classId, classId),
          eq(classMaterials.kind, 'format'),
          eq(classMaterials.materialId, row.id),
        ),
      )
      .run();
  }
}

export async function leaveClass(userId) {
  const profile = await learnerFor(userId);
  if (profile?.classId) {
    // Сначала убираем доступ класса к личным материалам выходящего.
    await unshareOwnMaterials(userId, profile.classId);
    const cls = await classRow(profile.classId);
    if (cls?.ownerId === userId) {
      const next = await db
        .select({ userId: learnerProfiles.userId })
        .from(learnerProfiles)
        .where(and(eq(learnerProfiles.classId, cls.id), eq(learnerProfiles.completed, true)))
        .all();
      const other = next.find((row) => row.userId !== userId);
      if (other) {
        await db.update(schoolClasses).set({ ownerId: other.userId }).where(eq(schoolClasses.id, cls.id)).run();
      } else {
        await db.delete(classInvites).where(eq(classInvites.classId, cls.id)).run();
        await db.delete(classMaterials).where(eq(classMaterials.classId, cls.id)).run();
        await db.delete(schoolClasses).where(eq(schoolClasses.id, cls.id)).run();
      }
    }
  }
  await db
    .update(learnerProfiles)
    .set({ classId: null, completed: false, updatedAt: new Date() })
    .where(eq(learnerProfiles.userId, userId))
    .run();
  return { ok: true };
}

export async function getInvite(userId) {
  const profile = await learnerFor(userId);
  if (!profile?.classId) throw new EndpointError('Ты не в классе', { code: 'NO_CLASS' });
  const invite = await db.select().from(classInvites).where(eq(classInvites.classId, profile.classId)).get();
  if (!invite) throw new EndpointError('Приглашение недоступно — попроси создать его заново', { code: 'NO_INVITE' });
  return { invite: invite.secret };
}

export async function resetInvite(userId) {
  const profile = await learnerFor(userId);
  const cls = await classRow(profile?.classId);
  if (!cls || cls.ownerId !== userId) {
    throw new EndpointError('Только создатель класса может обновить приглашение', { code: 'FORBIDDEN' });
  }
  const secret = randomCode();
  await db
    .insert(classInvites)
    .values({ classId: cls.id, secret, updatedAt: new Date() })
    .onConflictDoUpdate({ target: classInvites.classId, set: { secret, updatedAt: new Date() } })
    .run();
  return { invite: secret };
}

/* --------------------------- оформление работ --------------------------- */

export function formatToApi(row) {
  return {
    id: row.id,
    user_id: String(row.userId),
    subject: row.subject || '',
    paragraph: row.paragraph || '',
    name: row.name || '',
    kind: row.kind || 'image',
    content: row.content || '',
    storage_path: row.storagePath || '',
    created_at: iso(row.createdAt) || '',
    updated_at: iso(row.updatedAt) || '',
  };
}

export async function listFormats(userId, subject) {
  const rows = await visibleFormats(userId, subject);
  return rows.map(formatToApi);
}

export async function createFormat(userId, body = {}) {
  const content = String(body.content ?? '').trim();
  if (!content) throw new EndpointError('Оформление пустое — сначала распознай фото', { code: 'EMPTY' });
  const profile = await learnerFor(userId);
  const now = new Date();
  const row = {
    id: newId('fmt'),
    userId,
    classId: profile?.classId ?? null,
    subject: text(body.subject, 80),
    paragraph: text(body.paragraph, 200),
    name: text(body.name, 200),
    kind: text(body.kind, 20) || 'image',
    content: content.slice(0, 8000),
    storagePath: text(body.storage_path, 400),
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(formats).values(row).run();
  if (row.classId) await insertClassMaterial(row.classId, 'format', row.id);
  return formatToApi(row);
}

async function ownFormat(userId, id) {
  const row = await db.select().from(formats).where(eq(formats.id, id)).get();
  if (!row || (row.userId !== userId && !(await canReadMaterial(userId, 'format', id)))) {
    throw new EndpointError('Оформление не найдено', { code: 'NOT_FOUND' });
  }
  return row;
}

export async function getFormat(userId, id) {
  return formatToApi(await ownFormat(userId, id));
}

async function nextVersion(formatId) {
  const rows = await db
    .select({ number: formatVersions.number })
    .from(formatVersions)
    .where(eq(formatVersions.formatId, formatId))
    .all();
  return rows.reduce((max, row) => Math.max(max, Number(row.number || 0)), 0) + 1;
}

export async function updateFormat(userId, id, body = {}) {
  const row = await ownFormat(userId, id);
  if (row.userId !== userId) throw new EndpointError('Менять может только автор', { code: 'FORBIDDEN' });
  const content = String(body.content ?? row.content).trim().slice(0, 8000);
  const subject = 'subject' in body ? text(body.subject, 80) : row.subject;
  const paragraph = 'paragraph' in body ? text(body.paragraph, 200) : row.paragraph;
  const storagePath = 'storage_path' in body ? text(body.storage_path, 400) : row.storagePath;
  if (content && content !== row.content) {
    await db
      .insert(formatVersions)
      .values({
        id: newId('ver'),
        formatId: row.id,
        number: await nextVersion(row.id),
        subject: row.subject,
        paragraph: row.paragraph,
        content: row.content,
        storagePath: row.storagePath,
      })
      .run();
  }
  await db
    .update(formats)
    .set({ content, subject, paragraph, storagePath, updatedAt: new Date() })
    .where(eq(formats.id, row.id))
    .run();
  return formatToApi(await db.select().from(formats).where(eq(formats.id, row.id)).get());
}

export async function deleteFormat(userId, id) {
  const row = await ownFormat(userId, id);
  if (row.userId !== userId) throw new EndpointError('Удалять может только автор', { code: 'FORBIDDEN' });
  await db.delete(formatVersions).where(eq(formatVersions.formatId, row.id)).run();
  await db.delete(classMaterials).where(and(eq(classMaterials.kind, 'format'), eq(classMaterials.materialId, row.id))).run();
  await db.delete(formats).where(eq(formats.id, row.id)).run();
  return { ok: true };
}

export async function formatHistory(userId, id) {
  const row = await ownFormat(userId, id);
  const rows = await db
    .select()
    .from(formatVersions)
    .where(eq(formatVersions.formatId, row.id))
    .orderBy(desc(formatVersions.number))
    .all();
  return {
    versions: rows.map((item) => ({
      id: item.id,
      number: Number(item.number || 0),
      created_at: iso(item.createdAt) || '',
    })),
  };
}

export async function formatVersion(userId, id, versionId) {
  const row = await ownFormat(userId, id);
  const item = await db
    .select()
    .from(formatVersions)
    .where(and(eq(formatVersions.id, versionId), eq(formatVersions.formatId, row.id)))
    .get();
  if (!item) throw new EndpointError('Версия не найдена', { code: 'NOT_FOUND' });
  return {
    version: {
      id: item.id,
      number: Number(item.number || 0),
      subject: item.subject || '',
      paragraph: item.paragraph || '',
      content: item.content || '',
      storage_path: item.storagePath || '',
      created_at: iso(item.createdAt) || '',
    },
  };
}

/* ------------------------- ИИ: распознавание оформления ------------------------- */

const FORMAT_PREVIEW_PROMPT =
  'Ты превращаешь фото примеров оформления школьных работ из тетради в редактируемый скилл. ' +
  'Верни СТРОГО JSON без markdown и пояснений вида ' +
  '{"text":"правила оформления","drawings":[{"title":"название","where":"куда применять при решении","svg":"<svg ...>...</svg>"}]}. ' +
  'В text — конкретные правила: шапка, поля, нумерация задач, ход решения, ответы, подписи, выделения — до 2000 символов. ' +
  'В drawings — каждый заметный рисунок/чертёж/схему с фото: воспроизведи как SVG (stroke="currentColor", ' +
  'fill="none" у контуров фигур, fill="currentColor" у текста, никакого black, с width/height и viewBox, без фонов и скриптов), ' +
  'title — что это, where — в каких работах его применять. Если рисунков нет — "drawings": []. Только JSON.';

/* SVG приходит от модели и попадает в DOM. Оставляем только безобидные
   элементы рисования: без скриптов, стилей, внешних ссылок и обработчиков. */
const SVG_BLOCKED = [
  'script',
  'style',
  'foreignObject',
  'iframe',
  'object',
  'embed',
  'audio',
  'video',
  'source',
  'use',
  'image',
  'a',
  'animate',
  'animateTransform',
  'animateMotion',
  'set',
  'discard',
  'handler',
  'listener',
];

const SVG_ALLOWED = new Set([
  'svg',
  'g',
  'path',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'rect',
  'text',
  'tspan',
  'defs',
  'marker',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'pattern',
  'symbol',
  'title',
  'desc',
]);

function removeSvgElement(svg, tag) {
  const paired = new RegExp(`<\\s*${tag}\\b[\\s\\S]*?<\\s*\\/\\s*${tag}\\s*>`, 'gi');
  const single = new RegExp(`<\\s*${tag}\\b[^>]*\\/?>`, 'gi');
  return svg.replace(paired, '').replace(single, '');
}

export function sanitizeSvg(raw) {
  let svg = String(raw || '');
  if (!svg) return '';
  for (const tag of SVG_BLOCKED) svg = removeSvgElement(svg, tag);
  // Обработчики, ссылки и inline-стили не нужны ни одному школьному чертежу.
  svg = svg
    // Разделитель может быть пробелом или слэшем: <svg/onload=...> тоже опасен.
    .replace(/(?:[\s/])(?:on\w+|href|xlink:href|style|src|formaction)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, '')
    .replace(/data\s*:\s*text\/html/gi, '');
  // Незнакомые теги вырезаем целиком: так не протащить ни MathML, ни HTML-обёртки.
  svg = svg.replace(/<\/?([a-zA-Z][\w:-]*)(?:\s[^>]*)?>/g, (tag, name) =>
    SVG_ALLOWED.has(String(name)) ? tag : '',
  );
  return svg.slice(0, 8000);
}

function parseJsonLoose(raw) {
  const match = String(raw || '').match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

/** Фото/страницы примера → правила оформления и SVG-рисунки. */
export async function previewFormat(userId, body = {}) {
  const images = [];
  let total = 0;
  for (const item of Array.isArray(body.files) ? body.files : []) {
    const url = String(item?.data_url || '');
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(url) || url.length < 200) continue;
    // Одно фото до ~1,5 МБ, вся пачка — до ~6 МБ: иначе запрос к ИИ не пролезет.
    if (url.length > 2_000_000 || total + url.length > 6_000_000) continue;
    total += url.length;
    images.push(url);
    if (images.length >= 8) break;
  }
  if (!images.length) throw new EndpointError('Приложи хотя бы одно фото примера', { code: 'NO_IMAGES' });

  const texts = [];
  const drawings = [];
  const seen = new Set();
  for (const url of images) {
    try {
      const { text } = await askLlm({
        vision: true,
        maxTokens: 4000,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: FORMAT_PREVIEW_PROMPT },
              { type: 'image_url', image_url: { url } },
            ],
          },
        ],
      });
      const parsed = parseJsonLoose(text);
      const rules = String(parsed?.text || (parsed ? '' : text) || '').trim();
      if (rules) texts.push(rules.slice(0, 2500));
      for (const item of Array.isArray(parsed?.drawings) ? parsed.drawings.slice(0, 8) : []) {
        if (typeof item?.svg !== 'string' || !item.svg.includes('<svg')) continue;
        const svg = sanitizeSvg(item.svg);
        if (seen.has(svg)) continue;
        seen.add(svg);
        drawings.push({
          title: String(item.title || 'Рисунок').slice(0, 120),
          where: String(item.where || '').slice(0, 500),
          svg,
        });
      }
    } catch {
      /* одно фото не прочиталось — остальные всё равно пробуем */
    }
  }
  if (!texts.length && !drawings.length) {
    throw new EndpointError('ИИ не смог прочитать фото — попробуй другие снимки', { code: 'LLM_FAIL' });
  }

  let text = texts[0] || '';
  if (texts.length > 1) {
    try {
      const merged = await askLlm({
        maxTokens: 1800,
        messages: [
          { role: 'system', content: 'Отвечай только объединённым текстом правил, без пояснений.' },
          {
            role: 'user',
            content:
              'Объедини правила оформления из нескольких примеров в один скилл: убери повторы, сохрани все важные детали. До 2000 символов.\n\n' +
              texts.map((item, index) => `[Пример ${index + 1}]\n${item}`).join('\n\n'),
          },
        ],
      });
      text = String(merged.text || '').trim() || texts.join('\n\n');
    } catch {
      text = texts.join('\n\n');
    }
  }
  return { text: text.slice(0, 4000), drawings: drawings.slice(0, 12) };
}

/** Точечная правка рисунка по инструкции ученика. */
export async function fixDrawing(userId, body = {}) {
  const svg = String(body.svg || '');
  const instruction = String(body.instruction || '').trim();
  if (!svg.includes('<svg') || !instruction) {
    throw new EndpointError('Нужен рисунок и инструкция по правке', { code: 'BAD_INPUT' });
  }
  const { text } = await askLlm({
    maxTokens: 4000,
    messages: [
      {
        role: 'system',
        content:
          'Ты правишь SVG-рисунок для оформления школьной работы. Верни ТОЛЬКО готовый <svg>…</svg> без markdown. ' +
          'Сохрани стиль: stroke="currentColor", fill="none" у контуров, fill="currentColor" у текста, width/height и viewBox. ' +
          'Никаких скриптов, фонов и внешних ссылок.',
      },
      {
        role: 'user',
        content: `Рисунок «${String(body.title || 'Рисунок').slice(0, 120)}» (${String(body.where || '').slice(0, 300)}).\n\nТекущий SVG:\n${svg.slice(0, 8000)}\n\nЧто поправить: ${instruction.slice(0, 500)}`,
      },
    ],
  });
  const match = String(text).match(/<svg[\s\S]*?<\/svg>/i);
  if (!match) throw new EndpointError('Не удалось поправить рисунок — опиши правку иначе', { code: 'NO_SVG' });
  return {
    title: String(body.title || 'Рисунок').slice(0, 120),
    where: String(body.where || '').slice(0, 500),
    svg: sanitizeSvg(match[0]),
  };
}

/* ------------------------------ варианты КР ------------------------------ */

/** Варианты видны только автору и его классу — не всей школе и не чужим классам. */
export async function listVariants(userId, subject) {
  const profile = await learnerFor(userId);
  const where = profile?.classId
    ? and(eq(variants.subject, subject), or(eq(variants.userId, userId), eq(variants.classId, profile.classId)))
    : and(eq(variants.subject, subject), eq(variants.userId, userId));
  const rows = await db
    .select()
    .from(variants)
    .where(where)
    .orderBy(asc(variants.variantNumber))
    .all();
  return rows.map((row) => ({
    id: row.id,
    subject: row.subject,
    variant_number: Number(row.variantNumber || 0),
    created_at: iso(row.createdAt) || '',
  }));
}

export async function getVariant(userId, id) {
  const row = await db.select().from(variants).where(eq(variants.id, id)).get();
  const profile = await learnerFor(userId);
  const allowed =
    row &&
    (row.userId === userId ||
      (Boolean(row.classId) && Boolean(profile?.classId) && row.classId === profile.classId));
  if (!allowed) throw new EndpointError('Вариант не найден', { code: 'NOT_FOUND' });
  let paragraphs = [];
  try {
    const parsed = JSON.parse(row.paragraphs || '[]');
    if (Array.isArray(parsed)) paragraphs = parsed.map(String);
  } catch {
    paragraphs = [];
  }
  return {
    id: row.id,
    subject: row.subject,
    paragraphs,
    variant_number: Number(row.variantNumber || 0),
    answer_text: row.answerText || '',
    created_at: iso(row.createdAt) || '',
  };
}

export async function publishVariant(userId, body = {}) {
  const chatId = String(body.chat_id || '');
  const number = Number(body.variant_number);
  if (!chatId || !Number.isInteger(number) || number < 1 || number > 999) {
    throw new EndpointError('Нужны chat_id и номер варианта', { code: 'BAD_INPUT' });
  }
  const chat = await db.select().from(chats).where(eq(chats.id, chatId)).get();
  if (!chat) throw new EndpointError('Чат не найден', { code: 'NOT_FOUND' });
  const profile = await learnerFor(userId);
  if (chat.userId !== userId) {
    // В общем КР-чате класса решение публикует любой одноклассник.
    const shared =
      chat.kind === 'kr' && Boolean(chat.classId) && chat.classId === profile?.classId;
    if (!shared) throw new EndpointError('Чат не найден', { code: 'NOT_FOUND' });
  }
  const last = await db
    .select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.role, 'assistant')))
    .orderBy(desc(messages.createdAt))
    .limit(1)
    .get();
  if (!last?.content?.trim()) {
    throw new EndpointError('В чате пока нет ответа для публикации', { code: 'NO_ANSWER' });
  }
  // Вариант живёт в области класса; без класса — только у автора.
  const classId = chat.classId || profile?.classId || null;
  const exists = await db
    .select({ id: variants.id })
    .from(variants)
    .where(
      classId
        ? and(
            eq(variants.subject, chat.subject),
            eq(variants.variantNumber, number),
            eq(variants.classId, classId),
          )
        : and(
            eq(variants.subject, chat.subject),
            eq(variants.variantNumber, number),
            eq(variants.userId, userId),
            isNull(variants.classId),
          ),
    )
    .get();
  if (exists) throw new EndpointError('Такой вариант уже опубликован', { code: 'DUPLICATE' });
  const row = {
    id: newId('var'),
    userId,
    classId,
    subject: chat.subject,
    paragraphs: chat.paragraphs || '[]',
    variantNumber: number,
    answerText: String(last.content).slice(0, 60000),
    createdAt: new Date(),
  };
  await db.insert(variants).values(row).run();
  return { variant: { id: row.id, subject: row.subject, variant_number: row.variantNumber } };
}
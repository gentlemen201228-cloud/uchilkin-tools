import { table, integer, text, boolean, index, sql } from 'sdk/db';

/* Схема Mini App на Telegram Serverless.
   Пользователь определяется по проверенному initData (ctx.initData.user.id),
   поэтому отдельного пароля и таблицы сессий нет. */

export const users = table('users', {
  tgId: integer('tg_id').primaryKey(),
  name: text('name').notNull().default(''),
  username: text('username'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

export const settings = table('settings', {
  userId: integer('user_id').primaryKey(),
  apiBase: text('api_base').default(''),
  model: text('model').default(''),
  theme: text('theme'),
  notifications: boolean('notifications').default(true),
  defaultSubject: text('default_subject').default(''),
  onboardingComplete: boolean('onboarding_complete').default(false),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

export const chats = table(
  'chats',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull(),
    subject: text('subject').notNull().default(''),
    title: text('title').notNull().default(''),
    kind: text('kind').notNull().default('chat'),
    paragraphs: text('paragraphs').notNull().default('[]'),
    systemPrompt: text('system_prompt').notNull().default(''),
    dueDate: text('due_date'),
    classId: text('class_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    userIdx: index('idx_chats_user').on(t.userId),
    updatedIdx: index('idx_chats_updated').on(t.userId, t.updatedAt),
  }),
);

export const messages = table(
  'messages',
  {
    id: text('id').primaryKey(),
    chatId: text('chat_id').notNull(),
    userId: integer('user_id').notNull(),
    role: text('role').notNull(),
    content: text('content').notNull().default(''),
    model: text('model').notNull().default(''),
    reasoning: text('reasoning').notNull().default(''),
    thinkSeconds: integer('think_seconds').notNull().default(0),
    variant: integer('variant'),
    clientId: text('client_id'),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    chatIdx: index('idx_messages_chat').on(t.chatId, t.createdAt),
  }),
);

export const books = table(
  'books',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull().default(0),
    classId: text('class_id'),
    subject: text('subject').notNull().default(''),
    title: text('title').notNull(),
    author: text('author').notNull().default(''),
    year: integer('year'),
    pageCount: integer('page_count').notNull().default(0),
    /** SHA-256 файла: одинаковые книги не заливаем дважды. */
    sha256: text('sha256').notNull().default(''),
    size: integer('size').notNull().default(0),
    /** Сколько страниц с текстом уже разобрано (индекс для поиска). */
    textPages: integer('text_pages').notNull().default(0),
    paragraphs: text('paragraphs').notNull().default('[]'),
    /** uploading — файл ещё грузится; ready — можно читать; failed — разбор не удался. */
    indexState: text('index_state').notNull().default('uploading'),
    /** Почему разбор не удался — показываем в списке учебников. */
    indexError: text('index_error'),
    /** До какой страницы построен указатель «§/№» (скан идёт по порядку). */
    indexCursor: integer('index_cursor').notNull().default(0),
    storagePath: text('storage_path').notNull().default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    subjectIdx: index('idx_books_subject').on(t.subject),
    ownerIdx: index('idx_books_owner').on(t.userId, t.subject),
    shaIdx: index('idx_books_sha').on(t.userId, t.sha256),
  }),
);

/* Части PDF: байты лежат в Telegram, здесь только file_id и порядок. */
export const bookParts = table(
  'book_parts',
  {
    id: text('id').primaryKey(),
    bookId: text('book_id').notNull(),
    part: integer('part').notNull(),
    fileId: text('file_id').notNull().default(''),
    size: integer('size').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    partIdx: index('idx_book_parts_book').on(t.bookId, t.part),
  }),
);

export const bookPages = table(
  'book_pages',
  {
    id: text('id').primaryKey(),
    bookId: text('book_id').notNull(),
    page: integer('page').notNull(),
    content: text('content').notNull().default(''),
  },
  (t) => ({
    bookPageIdx: index('idx_book_pages_book').on(t.bookId, t.page),
  }),
);

/* Указатель страниц: «§ 12. Дроби · № 340–355». Строится из текста или по ИИ. */
export const bookIndex = table(
  'book_index',
  {
    id: text('id').primaryKey(),
    bookId: text('book_id').notNull(),
    page: integer('page').notNull(),
    label: text('label').notNull().default(''),
  },
  (t) => ({
    bookIndexIdx: index('idx_book_index_book').on(t.bookId, t.page),
  }),
);

/* Каталог готовых учебников: PDF лежит в Hugging Face, здесь карточка
   и связь с системной книгой (books.user_id = 0), у которой хранится индекс. */
export const catalogBooks = table(
  'catalog_books',
  {
    id: text('id').primaryKey(),
    bookId: text('book_id').notNull().default(''),
    subject: text('subject').notNull().default(''),
    grade: integer('grade').notNull().default(0),
    title: text('title').notNull().default(''),
    author: text('author').notNull().default(''),
    publisher: text('publisher').notNull().default(''),
    year: integer('year'),
    coverUrl: text('cover_url').notNull().default(''),
    sourceUrl: text('source_url').notNull().default(''),
    hfPath: text('hf_path').notNull().default(''),
    popular: integer('popular').notNull().default(0),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    catalogGradeIdx: index('idx_catalog_grade').on(t.grade, t.subject),
    catalogBookIdx: index('idx_catalog_book').on(t.bookId),
    catalogSourceIdx: index('idx_catalog_source').on(t.sourceUrl),
  }),
);

/* Выбранные пользователем книги каталога: только они участвуют в ответах. */
export const userCatalog = table(
  'user_catalog',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull(),
    catalogId: text('catalog_id').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    userCatalogIdx: index('idx_user_catalog_user').on(t.userId),
  }),
);

/* Фото и PDF, приложенные к чату: байты в Telegram, здесь file_id. */
export const attachments = table(
  'attachments',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull(),
    chatId: text('chat_id'),
    messageId: text('message_id'),
    name: text('name').notNull().default(''),
    mime: text('mime').notNull().default(''),
    kind: text('kind').notNull().default('image'),
    storagePath: text('storage_path').notNull().default(''),
    page: integer('page'),
    derivedFrom: text('derived_from'),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    attachChatIdx: index('idx_attachments_chat').on(t.chatId),
    attachUserIdx: index('idx_attachments_user').on(t.userId),
  }),
);
/* Служебные значения приложения: общий ключ ИИ и подобное.
   Клиенту не отдаются — только используются внутри endpoints. */
export const appConfig = table('app_config', {
  name: text('name').primaryKey(),
  value: text('value').notNull().default(''),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

/* Счётчики запросов: ключ — действие и пользователь, окно — в секундах Unix. */
export const rateLimits = table(
  'rate_limits',
  {
    bucket: text('bucket').primaryKey(),
    hits: integer('hits').notNull().default(0),
    windowStart: integer('window_start').notNull().default(0),
  },
  (t) => ({
    windowIdx: index('idx_rate_limits_window').on(t.windowStart),
  }),
);

/* Состояние диалога текстового бота: какой экран открыт и что ждём от ученика.
   Ключ — Telegram ID: аккаунт в боте и Mini App один и тот же. */
export const botSessions = table('bot_sessions', {
  tgId: integer('tg_id').primaryKey(),
  chatId: integer('chat_id'),
  state: text('state').notNull().default(''),
  data: text('data').notNull().default('{}'),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

/* Класс и профиль ученика: на tgcloud роль аккаунта играет Telegram.
   Приглашение — случайный код; он хранится у класса и показывается только участникам. */
export const schoolClasses = table(
  'school_classes',
  {
    id: text('id').primaryKey(),
    school: text('school').notNull().default(''),
    grade: integer('grade').notNull().default(8),
    letter: text('letter').notNull().default('А'),
    ownerId: integer('owner_id').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    ownerIdx: index('idx_school_classes_owner').on(t.ownerId),
  }),
);

export const classInvites = table(
  'class_invites',
  {
    classId: text('class_id').primaryKey(),
    secret: text('secret').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    secretIdx: index('idx_class_invites_secret').on(t.secret),
  }),
);

export const learnerProfiles = table('learner_profiles', {
  userId: integer('user_id').primaryKey(),
  firstName: text('first_name').notNull().default(''),
  lastName: text('last_name').notNull().default(''),
  school: text('school').notNull().default(''),
  grade: integer('grade').notNull().default(8),
  letter: text('letter').notNull().default('А'),
  classId: text('class_id'),
  showName: boolean('show_name').notNull().default(false),
  completed: boolean('completed').notNull().default(false),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

/* Общие материалы класса: учебники и оформления, которые видят одноклассники. */
export const classMaterials = table(
  'class_materials',
  {
    id: text('id').primaryKey(),
    classId: text('class_id').notNull(),
    kind: text('kind').notNull(),
    materialId: text('material_id').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    classMatIdx: index('idx_class_materials_class').on(t.classId, t.kind),
  }),
);

/* Оформление работ (скилл): текст правил; история правок — отдельными версиями. */
export const formats = table(
  'formats',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull(),
    classId: text('class_id'),
    subject: text('subject').notNull().default(''),
    paragraph: text('paragraph').notNull().default(''),
    name: text('name').notNull().default(''),
    kind: text('kind').notNull().default('image'),
    content: text('content').notNull().default(''),
    storagePath: text('storage_path').notNull().default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    formatUserIdx: index('idx_formats_user').on(t.userId, t.subject),
  }),
);

export const formatVersions = table(
  'format_versions',
  {
    id: text('id').primaryKey(),
    formatId: text('format_id').notNull(),
    number: integer('number').notNull().default(1),
    subject: text('subject').notNull().default(''),
    paragraph: text('paragraph').notNull().default(''),
    content: text('content').notNull().default(''),
    storagePath: text('storage_path').notNull().default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    versionIdx: index('idx_format_versions_format').on(t.formatId, t.number),
  }),
);

/* Опубликованные решения вариантов контрольной: их видят одноклассники. */
export const variants = table(
  'variants',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull(),
    /* Вариант принадлежит классу: чужие школы и классы его не видят. */
    classId: text('class_id'),
    subject: text('subject').notNull().default(''),
    paragraphs: text('paragraphs').notNull().default('[]'),
    variantNumber: integer('variant_number').notNull().default(1),
    answerText: text('answer_text').notNull().default(''),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    variantSubjectIdx: index('idx_variants_subject').on(t.subject, t.variantNumber),
    variantClassIdx: index('idx_variants_class').on(t.classId, t.subject, t.variantNumber),
  }),
);

/* Догоняющие уроки: карточки объяснений/примеров/практики. */
export const lessons = table(
  'lessons',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id').notNull(),
    subject: text('subject').notNull().default(''),
    paragraph: text('paragraph').notNull().default(''),
    title: text('title').notNull().default(''),
    cards: text('cards').notNull().default('[]'),
    createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
  },
  (t) => ({
    lessonUserIdx: index('idx_lessons_user').on(t.userId, t.createdAt),
  }),
);

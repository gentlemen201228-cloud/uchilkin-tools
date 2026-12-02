import { EndpointError, db } from 'sdk';
import { sql } from 'sdk/db';

/* Общие примитивы безопасности: криптостойкие идентификаторы и лимиты запросов.
   На tgcloud нет IP-адреса клиента, поэтому считаем по пользователю Telegram. */

const HEX = '0123456789abcdef';

/** Идентификатор с 96 битами случайности: угадать чужой ID нельзя. */
export function randomId(prefix = 'id') {
  const bytes = new Uint8Array(12);
  const c = typeof crypto !== 'undefined' ? crypto : null;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (const byte of bytes) out += HEX[byte >> 4] + HEX[byte & 15];
  return `${prefix}_${Date.now().toString(36)}_${out}`;
}

/**
 * Скользящее окно на пользователя. Одна атомарная UPSERT-операция:
 * параллельные запросы не теряют счётчик и не обходят лимит.
 */
export async function consumeRate(userId, action, limit, windowSeconds) {
  const bucket = `${action}:${userId}`;
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - windowSeconds;
  // Пишем через db.run: db.get предназначен только для чтения и отвергает INSERT.
  await db.run(sql`
    INSERT INTO rate_limits (bucket, hits, window_start)
    VALUES (${bucket}, 1, ${now})
    ON CONFLICT(bucket) DO UPDATE SET
      hits = CASE
        WHEN rate_limits.window_start <= ${cutoff} THEN 1
        ELSE rate_limits.hits + 1
      END,
      window_start = CASE
        WHEN rate_limits.window_start <= ${cutoff} THEN ${now}
        ELSE rate_limits.window_start
      END
  `);
  const row = await db.get(
    sql`SELECT hits, window_start FROM rate_limits WHERE bucket = ${bucket}`,
  );
  const hits = Number(row?.hits || 1);
  if (hits > limit) {
    const started = Number(row?.window_start || now);
    throw new EndpointError('Слишком много запросов — подожди немного и попробуй снова', {
      code: 'RATE_LIMIT',
      retry_after: Math.max(1, started + windowSeconds - now),
    });
  }
  return hits;
}

/** Удаляет старые счётчики, чтобы таблица не росла бесконечно. */
export async function pruneRateLimits() {
  const cutoff = Math.floor(Date.now() / 1000) - 24 * 60 * 60;
  await db.run(sql`DELETE FROM rate_limits WHERE window_start < ${cutoff}`);
}

import { db, fetch } from 'sdk';
import { eq } from 'sdk/db';
import { appConfig } from '../schema.js';

/* Постановка книги в облачную очередь.

   GitHub Actions запускается по repository_dispatch — это заметно быстрее,
   чем ждать ближайшего cron. Токен и репозиторий хранятся в app_config
   (задаются один раз через `endpoints/jobs action=config-set`) и наружу
   не отдаются. Если настройки нет, книга всё равно попадёт в cron-обход. */

const CONFIG_NAME = 'worker_dispatch';

export async function dispatchIndexRun(bookId) {
  const id = String(bookId || '');
  if (!id) return false;
  const row = await db.select().from(appConfig).where(eq(appConfig.name, CONFIG_NAME)).get();
  if (!row?.value) return false;
  let config;
  try {
    config = JSON.parse(row.value);
  } catch {
    return false;
  }
  const token = String(config?.token || '');
  const repo = String(config?.repo || '');
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return false;

  try {
    // Ответ на finish не должен ждать GitHub дольше нескольких секунд.
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'uchilkin-textbook-worker',
        },
        body: JSON.stringify({
          event_type: 'textbook-index',
          client_payload: { book_id: id },
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      return res.ok;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

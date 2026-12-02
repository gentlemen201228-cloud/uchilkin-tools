/* Адрес Mini App на Telegram Serverless.
   После первого `tgcloud push` CLI печатает его: https://app<id>.tgcloud.ai/
   Впишите сюда (со слэшем на конце) и сделайте push ещё раз — бот сам
   настроит меню-кнопку при первом /start. */
export const APP_URL = 'https://app9087379720.tgcloud.ai/';

/** Обложки сообщений бота лежат в опубликованном Mini App. */
export const BRAND_URL = APP_URL ? `${APP_URL}branding/` : '';

/** Провайдер ИИ по умолчанию — тот же шлюз, что и у сайта. */
export const DEFAULT_LLM_BASE = 'https://api.reformboss.com/v1';

/** Часть учебника. Telegram отдаёт боту файл только до 20 МБ, а через endpoint
    часть идёт в base64 (на треть больше байтов). 12 МБ оставляет запас.
    Крупные книги принимает Mini App — он режет PDF на такие же части. */
export const MAX_BOOK_PART_BYTES = 12 * 1024 * 1024;

/** Приватный dataset Hugging Face с PDF каталога. Файлы лежат в `catalog/…`.
    Наружу он закрыт: читать и скачивать можно только через Worker. */
export const HF_CATALOG_REPO = 'Boris20128/uchilkin-catalog';

/** Worker-прокси к приватному HF: добавляет токен и отдаёт Range. */
export const HF_CATALOG_BASE = 'https://catalog.uchilkin.online';

/** Ссылка на PDF из каталога — всегда через Worker, без токена в браузере. */
export function hfCatalogUrl(storagePath) {
  const path = String(storagePath || '').trim();
  if (!HF_CATALOG_BASE || !path.startsWith('catalog/')) return '';
  const encoded = path
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `${HF_CATALOG_BASE}/${encoded}`;
}
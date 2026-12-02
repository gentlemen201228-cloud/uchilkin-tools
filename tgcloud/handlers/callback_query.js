import { handleCallbackQuery } from '../lib/bot.js';

/* Кнопки меню и разделов. */
export default async function (query) {
  await handleCallbackQuery(query);
}

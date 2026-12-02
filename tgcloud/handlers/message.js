import { handleMessage } from '../lib/bot.js';

/* Любое сообщение в личном чате: команда, задание, фото, PDF или ответ
   на вопрос бота. Логика и экраны — в lib/bot.js. */
export default async function (message) {
  await handleMessage(message);
}

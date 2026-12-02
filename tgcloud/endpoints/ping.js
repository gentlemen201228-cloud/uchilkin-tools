/* Проверка, что endpoints и initData работают. Вызывается из Mini App:
   Telegram.WebApp.Serverless.call('ping', {}, cb). */
export default async function (input, ctx) {
  return {
    ok: true,
    user: ctx.initData?.user ?? null,
    echo: input ?? null,
    at: Date.now(),
  };
}
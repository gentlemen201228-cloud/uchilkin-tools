import { fetch, EndpointError } from 'sdk';
import {
  cleanProxyUrl,
  clearAiProxy,
  clearServiceKeys,
  getAiProxy,
  getServiceKeys,
  proxyStatus,
  setAiProxy,
  setServiceKeys,
} from '../lib/service.js';

/* Настройка общего пула ключей ИИ и прокси к шлюзу. Вызывается только через CLI:
   у настоящего вызова Mini App платформа всегда заполняет ctx.initData.auth_date,
   а `tgcloud run` передаёт ровно тот ctx, который ему дали. */
export default async function (input, ctx) {
  if (ctx?.initData?.auth_date) {
    throw new EndpointError('Настройка доступна только через CLI', { code: 'CLI_ONLY' });
  }

  const action = String(input?.action || 'status');

  if (action === 'set') {
    const raw = Array.isArray(input?.keys) ? input.keys : input?.key;
    const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
    const keys = [...new Set(list.map((key) => String(key || '').trim()).filter(Boolean))];
    if (!keys.length || keys.some((key) => key.length < 8 || key.length > 400)) {
      throw new EndpointError('Ключи выглядят некорректно', { code: 'BAD_KEY' });
    }
    const count = await setServiceKeys(keys);
    return { ok: true, configured: count > 0, count };
  }

  if (action === 'clear') {
    await clearServiceKeys();
    return { ok: true, configured: false, count: 0 };
  }

  if (action === 'proxy') {
    const url = cleanProxyUrl(input?.url);
    const secret = String(input?.secret || '').trim();
    if (!url) {
      throw new EndpointError('Нужен адрес вида https://…', { code: 'BAD_PROXY_URL' });
    }
    if (secret.length < 12 || secret.length > 400) {
      throw new EndpointError('Секрет прокси выглядит некорректно', { code: 'BAD_PROXY_SECRET' });
    }
    const saved = await setAiProxy(url, secret);
    return { ok: true, proxy: proxyStatus(saved) };
  }

  if (action === 'proxy-clear') {
    await clearAiProxy();
    return { ok: true, proxy: { configured: false } };
  }

  if (action === 'proxy-test') {
    const proxy = await getAiProxy();
    if (!proxy) return { ok: false, error: 'Прокси не настроен' };
    const started = Date.now();
    try {
      const res = await fetch(`${proxy.url}/health`, {
        headers: { 'x-proxy-secret': proxy.secret },
      });
      const text = await res.text();
      return {
        ok: res.ok,
        status: res.status,
        ms: Date.now() - started,
        proxy: proxyStatus(proxy),
        answer: String(text || '').slice(0, 200),
      };
    } catch (err) {
      return {
        ok: false,
        ms: Date.now() - started,
        proxy: proxyStatus(proxy),
        error: String(err?.message || err).slice(0, 200),
      };
    }
  }

  const keys = await getServiceKeys();
  const proxy = await getAiProxy();
  return { configured: keys.length > 0, count: keys.length, proxy: proxyStatus(proxy) };
}
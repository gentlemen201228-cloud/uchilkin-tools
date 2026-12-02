import { fetch, EndpointError } from 'sdk';
import { DEFAULT_LLM_BASE } from './config.js';
import { getAiProxy, getServiceKeys } from './service.js';

/* Запросы к OpenAI-совместимому шлюзу из endpoint.
   Ключи — общий пул в базе Telegram: клиент их не видит и не настраивает.
   Ответ endpoint отдаёт целиком: платформа не умеет стримить, зато клиент
   уже умеет принимать обычный JSON. */

/* Модели проверены через шлюз 30.11.2026 (через прокси, стабильный IP).
   `deepseek-v4.1-flash` и `glm-5.3` шлюз отдаёт с пустым content за ~16 с —
   поэтому первым идёт рабочий DeepSeek Flash, а не сломанная версия.
   Если шлюз починит v4.1-flash, её можно вернуть в начало списка. */
const TEXT_CHAIN = [
  'DeepSeek-V4-Flash',
  'deepseek-v4-pro',
  'gpt-4o-mini',
  'glm-4-flash',
  'qwen',
  'solar-mini4',
];

/* Проверено 02.12.2026: gpt-4o-mini отдаёт «нет рабочих каналов», а
   sensenova — внутреннюю ошибку провайдера. Qwen-omni читает страницы
   стабильно, поэтому он первый; старые модели оставлены запасными. */
const VISION_CHAIN = ['qwen3.5-omni-plus', 'qwen3.8-omni-flash', 'gpt-4o-mini', 'sensenova-6.8-flash-lite'];

/** Сколько моделей пробуем, сколько ключей на модель и сколько ждём каждый запрос. */
const ATTEMPTS = 6;
const KEYS_PER_MODEL = 2;
/** Общий бюджет: платформа обрывает endpoint раньше, чем 30 секунд. */
const TOTAL_BUDGET_MS = 20_000;
const ATTEMPT_TIMEOUT_MS = 18_000;
/** Прокси обрывает запрос раньше платформы (~30 с), чтобы успеть вернуть ошибку. */
const PROXY_TIMEOUT_MS = 18_000;
/** Прокси недоступен — 90 секунд не тратим время на него и идём напрямую. */
const PROXY_COOLDOWN_MS = 90_000;
/** Ошибки самого прокси, а не провайдера: на них переключаемся на прямой запрос. */
const PROXY_CODES = new Set(['NO_ACCESS', 'NO_KEY', 'PROXY_UPSTREAM', 'PROXY_NOT_FOUND']);

let proxyDownUntil = 0;

/** Адрес провайдера фиксирован; частные адреса и http запрещены. */
function assertSafeBase(raw) {
  const value = String(raw || DEFAULT_LLM_BASE).trim();
  const match = /^(https?):\/\/([^/?#]+)([^?#]*)$/i.exec(value);
  if (!match) {
    throw new EndpointError('Некорректный адрес провайдера ИИ', { code: 'BAD_BASE' });
  }
  const protocol = match[1].toLowerCase();
  const host = match[2].toLowerCase().replace(/:\d+$/, '');
  if (protocol !== 'https') {
    throw new EndpointError('Адрес провайдера ИИ должен начинаться с https://', { code: 'BAD_BASE' });
  }
  const blocked =
    host === 'localhost' ||
    host === '[::1]' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^0\./.test(host);
  if (blocked) throw new EndpointError('Этот адрес провайдера недоступен', { code: 'BAD_BASE' });
  return `${protocol}://${match[2]}${match[3] || ''}`.replace(/\/+$/, '');
}

/** Пул ключей один на всех: лежит в базе и клиенту не отдаётся. */
async function resolveKeys() {
  const keys = await getServiceKeys();
  if (keys.length) return keys;
  console.error('[llm] общий ключ не настроен: endpoints/setup action=set');
  throw new EndpointError('ИИ временно недоступен. Попробуйте позже.', {
    code: 'LLM_NOT_CONFIGURED',
  });
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim();
  }
  return '';
}

async function callModel({ base, key, model, messages, maxTokens, proxy }) {
  const body = JSON.stringify({
    model,
    messages,
    max_tokens: maxTokens,
    temperature: 0.25,
  });

  // Через прокси IP постоянный — шлюз не считает запросы «с разных адресов».
  if (proxy && Date.now() >= proxyDownUntil) {
    try {
      const res = await postJson(
        `${proxy.url}/v1/chat/completions`,
        body,
        { Authorization: `Bearer ${key}`, 'x-proxy-secret': proxy.secret },
        PROXY_TIMEOUT_MS,
      );
      proxyDownUntil = 0;
      return readReply(res, model);
    } catch (err) {
      // Прокси сам оборвал долгий ответ (18 с). Прямой запрос с высокой
      // вероятностью повиснет так же, а платформа уже близко к таймауту —
      // поэтому сразу отдаём ошибку, чтобы бот успел ответить ученику.
      if (err?.status === 504 || err?.code === 'PROXY_UPSTREAM') throw err;
      const proxyIssue =
        err?.proxy === true ||
        !err?.status ||
        err?.status === 404 ||
        err?.status === 405 ||
        err?.status === 502 ||
        err?.status === 503;
      if (!proxyIssue) throw err; // ответ провайдера (429, 401) — пусть решает пул ключей
      proxyDownUntil = Date.now() + PROXY_COOLDOWN_MS;
      console.error(
        `[llm] прокси недоступен (${String(err?.message || err).slice(0, 100)}), иду напрямую`,
      );
    }
  }

  const res = await postJson(
    `${base}/chat/completions`,
    body,
    { Authorization: `Bearer ${key}` },
    ATTEMPT_TIMEOUT_MS,
  );
  return readReply(res, model);
}

async function postJson(url, body, headers, timeoutMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const canTimer = controller && typeof setTimeout === 'function';
  const timer = canTimer ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body,
      ...(controller ? { signal: controller.signal } : {}),
    });
    return { status: res.status, ok: res.ok, raw: await res.text() };
  } finally {
    if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
  }
}

function readReply(res, fallbackModel) {
  let data = {};
  try {
    data = res.raw ? JSON.parse(res.raw) : {};
  } catch {
    data = {};
  }
  const code = String(data?.error?.code || '');
  if (!res.ok) {
    const detail =
      data?.error?.message || data?.message || data?.error || `HTTP ${res.status}`;
    const err = new Error(String(detail).slice(0, 300));
    err.status = res.status;
    err.code = code;
    err.retryable = res.status === 429 || res.status >= 500;
    // Так отвечает сам прокси, а не шлюз: ключ и модель тут ни при чём.
    if (PROXY_CODES.has(code)) err.proxy = true;
    throw err;
  }
  const choice = data?.choices?.[0];
  const text = textOf(choice?.message?.content ?? choice?.text);
  if (!text) {
    const err = new Error('пустой ответ модели');
    err.retryable = true;
    // Сломанная на шлюзе модель отвечает так же для любого ключа: сразу
    // переходим к следующей модели, а не жжём по 16 секунд на каждый ключ.
    err.empty = true;
    throw err;
  }
  return { text, model: data?.model || fallbackModel };
}

/**
 * Будит прокси после сна Render. Ошибку не поднимаем: запрос всё равно
 * уйдёт либо через прокси, либо напрямую. В /me вызывается без ожидания.
 */
export async function warmAiProxy() {
  const proxy = await getAiProxy().catch(() => null);
  if (!proxy) return false;
  const started = Date.now();
  try {
    const res = await fetch(`${proxy.url}/health`, {
      headers: { 'x-proxy-secret': proxy.secret },
    });
    proxyDownUntil = res.ok ? 0 : Date.now() + PROXY_COOLDOWN_MS;
    return res.ok;
  } catch {
    proxyDownUntil = Date.now() + PROXY_COOLDOWN_MS;
    console.error(`[llm] прокси не проснулся за ${Date.now() - started} мс`);
    return false;
  }
}

/**
 * Спрашивает модель по цепочке: первая ответившая побеждает.
 * vision=true — в сообщениях есть картинки, идут только зрячие модели.
 */
export async function askLlm({ messages, maxTokens = 4096, vision = false }) {
  const keys = await resolveKeys();
  const base = assertSafeBase(DEFAULT_LLM_BASE);
  // Один стабильный IP для шлюза; если прокси не настроен или упал — прямой запрос.
  const proxy = await getAiProxy().catch(() => null);
  const models = vision ? VISION_CHAIN : TEXT_CHAIN;
  // Каждый запрос начинает с разного ключа, чтобы нагрузка делилась по пулу.
  const startKey = Math.floor(Math.random() * keys.length);

  let lastError = null;
  let rejected = 0;
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  for (const model of models.slice(0, ATTEMPTS)) {
    if (Date.now() >= deadline) break;
    const tries = Math.min(keys.length, KEYS_PER_MODEL);
    let modelBroken = false;
    for (let i = 0; i < tries; i += 1) {
      if (Date.now() >= deadline) break;
      const key = keys[(startKey + i) % keys.length];
      try {
        return await callModel({ base, key, model, messages, maxTokens, proxy });
      } catch (err) {
        lastError = err;
        console.error(`[llm] ${model}: ${String(err?.message || err).slice(0, 160)}`);
        // Прокси уже выждал свой лимит и оборвал запрос. Ещё одна попытка не
        // успеет до таймаута платформы, а ученик останется без ответа —
        // поэтому сразу отдаём понятную ошибку, бот успеет её показать.
        if (err?.code === 'PROXY_UPSTREAM' || (err?.proxy === true && err?.status === 504)) {
          throw new EndpointError('ИИ не ответил вовремя. Попробуй ещё раз или пришли задание фото.', {
            code: 'LLM_TIMEOUT',
          });
        }
        if (err?.empty) {
          modelBroken = true; // пустой ответ — виновата модель, не ключ
          break;
        }
        if (err?.status === 401 || err?.status === 403) {
          // 403 «модель недоступна ключу» относится ко всему пулу — сразу дальше.
          if (err?.status === 403 && /model|token_model_not_allowed/i.test(String(err?.message || ''))) {
            modelBroken = true;
            break;
          }
          rejected += 1;
          continue; // ключ не принят — пробуем другой
        }
        if (err?.status === 429 || (err?.status >= 500 && err?.status < 600)) continue;
        break; // ошибка модели/запроса — переходим к следующей модели
      }
    }
    if (modelBroken) continue;
  }

  if (lastError?.status === 401 || lastError?.status === 403 || rejected >= keys.length) {
    throw new EndpointError('ИИ временно недоступен. Попробуйте позже.', { code: 'LLM_UNAVAILABLE' });
  }
  if (lastError?.status === 429) {
    throw new EndpointError('ИИ перегружен. Попробуйте через минуту.', { code: 'RATE_LIMIT' });
  }

  console.error(`[llm] последняя ошибка: ${String(lastError?.message || 'нет').slice(0, 200)}`);
  throw new EndpointError('ИИ не ответил. Попробуйте ещё раз.', { code: 'LLM_FAILED' });
}

/** Ответ может прийти JSON-строкой в markdown-заборе — вырезаем объект. */
export function parseJsonObject(raw) {
  const text = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}
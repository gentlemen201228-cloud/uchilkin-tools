import { db } from 'sdk';
import { eq } from 'sdk/db';
import { appConfig } from '../schema.js';

/* Служебные значения, которые клиент не должен видеть.
   Здесь лежит общий пул ключей ИИ: они уходят только в запросах к провайдеру. */

const LLM_KEYS = 'llm_key';
/** Прокси к шлюзу ИИ: адрес и общий секрет. Нужен, когда у платформы меняются IP. */
const AI_PROXY = 'llm_proxy';

function splitKeys(value) {
  return [...new Set(
    String(value || '')
      .split(',')
      .map((key) => key.trim())
      .filter(Boolean),
  )];
}

export async function getServiceKeys() {
  const row = await db.select().from(appConfig).where(eq(appConfig.name, LLM_KEYS)).get();
  return splitKeys(row?.value);
}

export async function getServiceKey() {
  return (await getServiceKeys())[0] || '';
}

/** keys — массив или строка через запятую. */
export async function setServiceKeys(keys) {
  const list = Array.isArray(keys) ? splitKeys(keys.join(',')) : splitKeys(keys);
  await db
    .insert(appConfig)
    .values({ name: LLM_KEYS, value: list.join(',') })
    .onConflictDoUpdate({
      target: appConfig.name,
      set: { value: list.join(','), updatedAt: new Date() },
    })
    .run();
  return list.length;
}

export async function clearServiceKeys() {
  await db.delete(appConfig).where(eq(appConfig.name, LLM_KEYS)).run();
}

/** Адрес прокси приводим к виду https://host без хвостового слэша. */
export function cleanProxyUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[^\s]*)?$/i.test(value)) return '';
  return value;
}

function readProxy(row) {
  if (!row?.value) return null;
  try {
    const data = JSON.parse(row.value);
    const url = cleanProxyUrl(data?.url);
    const secret = String(data?.secret || '').trim();
    if (!url || !secret) return null;
    return { url, secret };
  } catch {
    return null;
  }
}

export async function getAiProxy() {
  const row = await db.select().from(appConfig).where(eq(appConfig.name, AI_PROXY)).get();
  return readProxy(row);
}

export async function setAiProxy(url, secret) {
  const clean = cleanProxyUrl(url);
  const token = String(secret || '').trim();
  if (!clean || !token) return null;
  const value = JSON.stringify({ url: clean, secret: token });
  await db
    .insert(appConfig)
    .values({ name: AI_PROXY, value })
    .onConflictDoUpdate({
      target: appConfig.name,
      set: { value, updatedAt: new Date() },
    })
    .run();
  return { url: clean, secret: token };
}

export async function clearAiProxy() {
  await db.delete(appConfig).where(eq(appConfig.name, AI_PROXY)).run();
}

/** Публичная часть для статуса: без секрета. */
export function proxyStatus(proxy) {
  if (!proxy) return { configured: false };
  const host = /^https:\/\/([^/]+)/i.exec(proxy.url)?.[1] || '';
  return { configured: true, url: proxy.url, host };
}
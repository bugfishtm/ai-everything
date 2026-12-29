import { config } from './config.js';
import { exec, q1 } from './db.js';

const cache = new Map<string, unknown>();

export async function getSetting<T>(k: string, def: T): Promise<T> {
  if (cache.has(k)) return cache.get(k) as T;
  const row = await q1<{ v: unknown }>('SELECT v FROM settings WHERE k = ?', [k]);
  // JSON columns arrive parsed (db.ts typeCast) — on MySQL and MariaDB alike
  const v = row ? row.v : def;
  cache.set(k, v);
  return v as T;
}

export async function setSetting(k: string, v: unknown): Promise<void> {
  await exec('INSERT INTO settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [k, JSON.stringify(v)]);
  cache.set(k, v);
}

export async function registrationOpen(): Promise<boolean> {
  return (await getSetting<string>('registration', config.registrationDefault)) === 'open';
}

/**
 * A web address an admin typed: "" stays empty (no link), "example.com/x" becomes https://.
 * null = not an http(s) address — it ends up as a link on every page, so nothing else gets through.
 */
export function webAddress(input: string): string | null {
  const v = input.trim();
  if (!v) return '';
  // ("localhost:8080" and "example.com:8443/x" have no scheme either — "javascript:…" has one)
  const full = /^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(v) ? v : `https://${v}`;
  try {
    const u = new URL(full);
    return /^https?:$/.test(u.protocol) && u.hostname && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

export interface LegalLinks {
  impressumUrl: string;
  privacyUrl: string;
}

/** Links to the operator's impressum and privacy policy: shown at the login and on every page. */
export async function legalLinks(): Promise<LegalLinks> {
  return {
    impressumUrl: await getSetting<string>('impressumUrl', webAddress(config.impressumUrl) ?? ''),
    privacyUrl: await getSetting<string>('privacyUrl', webAddress(config.privacyUrl) ?? ''),
  };
}

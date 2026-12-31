// @ts-nocheck — ported from the standalone ledger-tripwire core (zero-dependency, tested).
// Shared helpers for ledger-tripwire: hashing, canonical JSON, atomic file
// writes, a directory-based lock and text tokenizing. No dependencies.

import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Hash of an empty chain (the `prev` of the very first event). */
export const GENESIS_HASH = '0'.repeat(64);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

/** JSON with sorted keys, so the same data always serializes (and hashes) the same way. */
export function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** Ledger text is always stored with LF line endings so it hashes the same on every OS. */
export function normalizeText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

export function nowIso() {
  return new Date().toISOString();
}

/** FNV-1a, 32-bit. Used for feature hashing. */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Words and numbers. "3.1%", "14:30", "ETH-USDT" and "api.v2" stay single tokens.
const TOKEN_RE = /[\p{L}\p{N}]+(?:[._\-+:\/][\p{L}\p{N}]+)*%?/gu;

export function tokenize(text) {
  const out = [];
  const s = String(text ?? '').normalize('NFKC').toLowerCase();
  for (const m of s.matchAll(TOKEN_RE)) out.push(m[0]);
  return out;
}

// Small English stopword list. Deliberately conservative: words that carry
// trading meaning ("long", "short", "size", "entry", "right") are kept.
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while', 'of', 'to', 'in', 'on',
  'at', 'by', 'for', 'with', 'without', 'from', 'into', 'onto', 'over', 'under', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'done', 'have', 'has', 'had', 'i', 'im',
  'me', 'my', 'mine', 'we', 'us', 'our', 'you', 'your', 'he', 'him', 'his', 'she', 'her', 'it', 'its',
  'they', 'them', 'their', 'this', 'that', 'these', 'those', 'there', 'here', 'what', 'which', 'who',
  'whom', 'whose', 'why', 'how', 'as', 'so', 'than', 'too', 'very', 'can', 'could', 'should', 'would',
  'will', 'shall', 'may', 'might', 'must', 'not', 'no', 'yes', 'and', 'or', 'but', 's', 't', 're',
  've', 'll', 'd', 'm', 'just', 'about', 'up', 'down', 'out', 'off', 'again', 'now', 'please', 'some',
  'any', 'all', 'also', 'been', 'being', 'get', 'got', 'let', 'like',
]);

export function contentTokens(text) {
  return tokenize(text).filter((t) => !STOPWORDS.has(t));
}

export function isNumberToken(token) {
  return /\d/.test(token);
}

/** Character n-grams with word-boundary markers, e.g. "^sli", "slip", ... (roughly matches morphology). */
export function charNgrams(word, n) {
  if (!(n > 0)) return [];
  const padded = `^${word}$`;
  const out = [];
  if (padded.length <= n) return [padded];
  for (let i = 0; i + n <= padded.length; i++) out.push(padded.slice(i, i + n));
  return out;
}

export async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

export async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Windows returns these when another process (OneDrive sync, antivirus) briefly holds the file.
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST']);

/** Write to a temp file in the same directory, then rename over the target (atomic on the same volume). */
export async function atomicWriteFile(filePath, data, { retries = 12, delayMs = 50 } = {}) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid.toString(36)}-${randomBytes(4).toString('hex')}`);
  await fs.writeFile(tmp, data, { flush: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, filePath);
      return;
    } catch (err) {
      if (attempt >= retries || !TRANSIENT.has(err.code)) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      await sleep(delayMs * (attempt + 1));
    }
  }
}

export async function atomicWriteJson(filePath, obj) {
  return atomicWriteFile(filePath, JSON.stringify(obj, null, 2) + '\n');
}

/**
 * Serialize writers with a lock directory (`mkdir` is atomic). A lock older
 * than `staleMs` (a crashed writer) is stolen automatically. Each holder writes
 * a random token into owner.json: a stale lock is stolen by atomically renaming
 * it away first, and the finally block only removes the lock if the owner token
 * is still ours (a holder that stalled past staleMs cannot delete a new holder's
 * lock).
 */
export async function withLock(lockDir, fn, { timeoutMs = 10000, staleMs = 60000, pollMs = 20 } = {}) {
  await fs.mkdir(path.dirname(lockDir), { recursive: true });
  const started = Date.now();
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  for (;;) {
    try {
      await fs.mkdir(lockDir);
      await fs.writeFile(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token, at: nowIso() })).catch(() => {});
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const st = await fs.stat(lockDir);
        stale = Date.now() - st.mtimeMs > staleMs;
      } catch { /* vanished between mkdir and stat: just retry */ }
      if (stale) {
        const trash = `${lockDir}.stale-${randomBytes(4).toString('hex')}`;
        await fs.rename(lockDir, trash).then(() => fs.rm(trash, { recursive: true, force: true })).catch(() => {});
        continue;
      }
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for lock: ${lockDir}`);
      await sleep(pollMs);
    }
  }
  try {
    return await fn();
  } finally {
    let cur = null;
    try {
      cur = JSON.parse(await fs.readFile(path.join(lockDir, 'owner.json'), 'utf8'));
    } catch { cur = null; }
    if (cur && cur.token === token) await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function truncate(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const marker = ` …[+${s.length - maxChars} chars]`;
  return s.slice(0, Math.max(0, maxChars - marker.length)).replace(/\s+$/, '') + marker;
}

/** Rough token estimate (characters / 4). Used only for budgets, never for accounting. */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

export function isLoopbackHost(host) {
  if (!host) return false;
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

export function isLoopbackOrigin(origin) {
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

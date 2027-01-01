// @ts-nocheck — ported from the standalone ledger-tripwire core (zero-dependency, tested).
// The Ledger: an append-only, hash-chained event log stored as Markdown notes
// that Obsidian can open directly. Nothing in it is ever edited or summarized
// in place. Each note carries a `prev` hash and its own hash, so any later
// change to an event (or a deleted event) is detectable.
//
// Tamper-evident, not tamper-proof: someone who rewrites the whole chain can
// make it verify. Pin the head outside the ledger (git commits from `lt sleep`,
// or the manifest) to close that gap.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  GENESIS_HASH,
  atomicWriteFile,
  canonicalJson,
  contentTokens,
  isNumberToken,
  normalizeText,
  nowIso,
  readJsonFile,
  sha256hex,
  withLock,
} from './util.js';
import { parseYamlSubset, splitFrontmatter } from './yaml.js';

const FILE_RE = /^(\d{6,})-([0-9a-f]{10})\.md$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_.-]{0,48}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function computeEventHash(fields) {
  const { seq, ts, kind, regime, prev, meta, text } = fields;
  return sha256hex(canonicalJson({ seq, ts, kind, regime, prev, meta: meta ?? {}, text }));
}

function assertSlug(value, label) {
  if (typeof value !== 'string' || !SLUG_RE.test(value)) {
    throw new Error(`Invalid ${label} "${value}": use lowercase letters, digits, "-", "_" or "." (max 49 characters).`);
  }
}

function coerceText(text) {
  if (typeof text === 'string') return normalizeText(text);
  return normalizeText(JSON.stringify(text, null, 2));
}

export function eventId(seq, hash) {
  return `${String(seq).padStart(6, '0')}-${hash.slice(0, 10)}`;
}

/**
 * The exact bytes of a ledger note. `event` is the integrity anchor: one JSON
 * string (so Obsidian's property editor treats it as plain text). The raw
 * text itself lives only in the note body; the anchor's hash covers it.
 */
function renderEventFile(ev) {
  const anchor = JSON.stringify({ seq: ev.seq, ts: ev.ts, kind: ev.kind, regime: ev.regime, prev: ev.prev, hash: ev.hash, meta: ev.meta });
  return `---\nevent: ${JSON.stringify(anchor)}\nid: ${ev.id}\nseq: ${ev.seq}\nts: ${ev.ts}\nkind: ${ev.kind}\nregime: ${ev.regime}\n---\n${ev.text}\n`;
}

/** Parse one ledger note back into an event (without checking the hash). */
export function parseEventRaw(raw) {
  const { frontmatter, body, hasFrontmatter } = splitFrontmatter(raw);
  if (!hasFrontmatter) throw new Error('missing frontmatter');
  const fm = parseYamlSubset(frontmatter);
  let anchor = fm.event;
  if (typeof anchor === 'string') {
    try { anchor = JSON.parse(anchor); } catch { throw new Error('event anchor is not valid JSON'); }
  }
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) throw new Error('missing event anchor');
  const text = bodyText(body);
  return {
    id: eventId(anchor.seq, anchor.hash),
    seq: anchor.seq,
    ts: anchor.ts,
    kind: anchor.kind,
    regime: anchor.regime,
    prev: anchor.prev,
    hash: anchor.hash,
    meta: anchor.meta ?? {},
    text,
  };
}

/** The note body is the raw text followed by exactly one line break. */
function bodyText(body) {
  if (body.endsWith('\n')) return body.slice(0, -1);
  return body;
}

/** Recompute an event's hash from its parsed fields. */
export function checkEventIntegrity(ev) {
  if (typeof ev.seq !== 'number' || !Number.isInteger(ev.seq) || ev.seq < 1) return { ok: false, reason: 'invalid seq' };
  if (typeof ev.hash !== 'string' || !HEX64_RE.test(ev.hash)) return { ok: false, reason: 'malformed hash' };
  if (typeof ev.prev !== 'string' || !HEX64_RE.test(ev.prev)) return { ok: false, reason: 'malformed prev' };
  if (ev.id !== eventId(ev.seq, ev.hash)) return { ok: false, reason: 'id does not match seq/hash' };
  if (computeEventHash(ev) !== ev.hash) return { ok: false, reason: 'content does not match its hash' };
  return { ok: true };
}

export class Ledger {
  constructor(dir) {
    this.dir = dir;
    this.headFile = path.join(dir, '.head');
    this.lockDir = path.join(dir, '.lock');
    this.quarantineDir = path.join(dir, '.quarantine');
    this.lastRecovery = [];
  }

  static async open(dir) {
    const ledger = new Ledger(dir);
    await fs.mkdir(dir, { recursive: true });
    return ledger;
  }

  /** `{seq, hash}` of the newest event, or the genesis values for an empty ledger. */
  async head() {
    const h = await readJsonFile(this.headFile);
    if (!h || typeof h.hash !== 'string') return { seq: 0, hash: GENESIS_HASH };
    return { seq: Number(h.seq) || 0, hash: h.hash };
  }

  /**
   * Append one event. Writers are serialized by a lock; the note is written
   * before the head pointer, so a crash can only ever leave a complete orphan
   * note that `recover()` adopts on the next append.
   */
  async append(kind, text, { regime = 'unknown', meta = {} } = {}) {
    assertSlug(kind, 'kind');
    assertSlug(regime, 'regime');
    if (meta === undefined || meta === null) meta = {};
    if (typeof meta !== 'object' || Array.isArray(meta)) throw new Error('meta must be an object');
    const body = coerceText(text);
    return withLock(this.lockDir, async () => {
      this.lastRecovery = await this.recover();
      const head = await this.head();
      const seq = head.seq + 1;
      const ts = nowIso();
      const hash = computeEventHash({ seq, ts, kind, regime, prev: head.hash, meta, text: body });
      const ev = { id: eventId(seq, hash), seq, ts, kind, regime, prev: head.hash, hash, meta, text: body };
      // Monthly sharding (BC v2): new notes live under LEDGER/YYYY-MM/ so no directory grows
      // without bound. Existing flat notes stay where they are; eventFiles() reads both.
      const month = typeof ev.ts === 'string' ? ev.ts.slice(0, 7) : '';
      const sub = /^\d{4}-\d{2}$/.test(month) ? month : '';
      ev.file = sub ? `${sub}/${ev.id}.md` : `${ev.id}.md`;
      await atomicWriteFile(path.join(this.dir, ev.file), renderEventFile(ev));
      await atomicWriteFile(this.headFile, JSON.stringify({ seq, hash }) + '\n');
      return ev;
    });
  }

  /**
   * Reconcile the head pointer with the notes on disk. The notes are the
   * source of truth; the pointer is only a cache.
   *  - A valid orphan (a complete note written just before a crash) is adopted.
   *  - A pointer that disagrees with the note it names, while the notes chain
   *    correctly past it (a partial restore), is rebuilt from the notes.
   *  - An unreadable or altered orphan is moved to `.quarantine/` (reversible)
   *    so it cannot break the chain.
   *  - A pointer ahead of the notes (events missing) is left alone for
   *    `verify()` to report.
   */
  async recover() {
    const actions = [];
    for (;;) {
      const head = await this.head();
      const files = await this.eventFiles();
      const maxSeq = files.length ? files[files.length - 1].seq : 0;
      // Decisions below trust the head, so first make sure it is trustworthy.
      if (head.seq > 0 && !(await this._headMatchesNote(head, files))) {
        const last = head.seq <= maxSeq ? await this._verifiedPrefix() : null;
        if (!last || last.seq < head.seq) break; // cannot tell which side is wrong: leave it for `verify()`
        await atomicWriteFile(this.headFile, JSON.stringify({ seq: last.seq, hash: last.hash }) + '\n');
        actions.push({ action: 'head-rebuilt', seq: last.seq });
        continue;
      }
      const ahead = files.filter((f) => f.seq > head.seq);
      if (!ahead.length) break;
      const next = ahead[0];
      if (next.seq !== head.seq + 1) break;
      let ev = null;
      try { ev = await this._readFile(next.file); } catch { ev = null; }
      if (ev && ev.prev === head.hash && checkEventIntegrity(ev).ok) {
        await atomicWriteFile(this.headFile, JSON.stringify({ seq: ev.seq, hash: ev.hash }) + '\n');
        actions.push({ action: 'adopted', id: ev.id });
        continue;
      }
      const dest = path.join(this.quarantineDir, `${path.basename(next.file)}.${Date.now()}`);
      await fs.mkdir(this.quarantineDir, { recursive: true });
      await fs.rename(path.join(this.dir, next.file), dest);
      actions.push({ action: 'quarantined', file: next.file, to: path.relative(this.dir, dest) });
    }
    return actions;
  }

  /** Does the head pointer name a note that exists, verifies, and carries exactly that hash? */
  async _headMatchesNote(head, files) {
    const f = files.find((x) => x.seq === head.seq);
    if (!f) return false;
    try {
      const ev = await this._readFile(f.file);
      return ev.hash === head.hash && checkEventIntegrity(ev).ok;
    } catch {
      return false;
    }
  }

  /** The last event of the longest unbroken, verifying run of notes that starts at sequence 1. */
  async _verifiedPrefix() {
    let prev = GENESIS_HASH;
    let expected = 1;
    let last = null;
    for (const f of await this.eventFiles()) {
      let ev;
      try {
        ev = await this._readFile(f.file);
      } catch {
        break;
      }
      if (ev.seq !== expected || ev.prev !== prev || !checkEventIntegrity(ev).ok) break;
      prev = ev.hash;
      last = ev;
      expected++;
    }
    return last;
  }

  /**
   * Ledger notes on disk, sorted by sequence number. Back-compatible with the
   * original flat layout (LEDGER/*.md) and the monthly shards (LEDGER/YYYY-MM/*.md).
   * `file` is always relative to the ledger root.
   */
  async eventFiles() {
    let entries;
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const out = [];
    for (const ent of entries) {
      const name = ent.name;
      if (ent.isDirectory() && /^\d{4}-\d{2}$/.test(name)) {
        let inner;
        try { inner = await fs.readdir(path.join(this.dir, name)); } catch { continue; }
        for (const fn of inner) {
          const m = FILE_RE.exec(fn);
          if (m) out.push({ file: `${name}/${fn}`, seq: Number(m[1]) });
        }
        continue;
      }
      const m = FILE_RE.exec(name);
      if (m) out.push({ file: name, seq: Number(m[1]) });
    }
    return out.sort((a, b) => a.seq - b.seq || a.file.localeCompare(b.file));
  }

  async _readFile(file) {
    const ev = parseEventRaw(await fs.readFile(path.join(this.dir, file), 'utf8'));
    ev.file = file;
    return ev;
  }

  /** One event by id (`000007-3f9a1c2b5e`) or sequence number. Returns null if absent. */
  async readEvent(idOrSeq) {
    if (typeof idOrSeq === 'number' || /^\d+$/.test(String(idOrSeq))) {
      const seq = Number(idOrSeq);
      const f = (await this.eventFiles()).find((x) => x.seq === seq);
      if (!f) return null;
      return this._readFile(f.file);
    }
    const id = String(idOrSeq).replace(/\.md$/, '');
    if (!/^\d{6,}-[0-9a-f]{10}$/.test(id)) return null; // only a real ledger note id (no path traversal)
    const f = (await this.eventFiles()).find((x) => x.file === `${id}.md` || x.file.endsWith(`/${id}.md`));
    if (!f) return null;
    return this._readFile(f.file);
  }

  /** Events with a sequence number greater than `seq` — reads only the newer notes (incremental sync). */
  async readSince(seq) {
    const out = [];
    for (const f of await this.eventFiles()) {
      if (f.seq <= seq) continue;
      try {
        out.push(await this._readFile(f.file));
      } catch (err) {
        out.push({ id: path.basename(f.file, '.md'), file: f.file, seq: f.seq, error: err.message });
      }
    }
    return out;
  }

  /** Every event in chain order. Unreadable notes come back with an `error` field instead of throwing. */
  async list() {
    const out = [];
    for (const f of await this.eventFiles()) {
      try {
        out.push(await this._readFile(f.file));
      } catch (err) {
        out.push({ id: path.basename(f.file, '.md'), file: f.file, seq: f.seq, error: err.message });
      }
    }
    return out;
  }

  /**
   * Walk the chain. Reports gaps (deleted events), duplicate sequence numbers,
   * altered content, broken `prev` links and a head pointer that disagrees
   * with the notes.
   */
  async verify() {
    const problems = [];
    const files = await this.eventFiles();
    const head = await this.head();
    const seen = new Map();
    for (const f of files) {
      if (seen.has(f.seq)) problems.push({ type: 'duplicate-seq', file: f.file, detail: `same sequence number as ${seen.get(f.seq)}` });
      seen.set(f.seq, f.file);
    }
    let prev = GENESIS_HASH;
    let expectedSeq = 1;
    let lastSeq = 0;
    let checked = 0;
    for (const f of files) {
      let ev;
      try {
        ev = await this._readFile(f.file);
      } catch (err) {
        problems.push({ type: 'unreadable', file: f.file, detail: err.message });
        continue;
      }
      if (ev.seq !== expectedSeq) {
        problems.push({ type: 'gap', file: f.file, detail: `expected sequence ${expectedSeq}, found ${ev.seq}` });
        expectedSeq = ev.seq;
      }
      const integrity = checkEventIntegrity(ev);
      if (!integrity.ok) problems.push({ type: 'hash-mismatch', file: f.file, detail: integrity.reason });
      if (ev.prev !== prev) {
        problems.push({ type: 'chain-broken', file: f.file, detail: `prev ${ev.prev.slice(0, 10)}… but the previous event hashes to ${prev.slice(0, 10)}…` });
      }
      prev = ev.hash;
      lastSeq = ev.seq;
      expectedSeq++;
      checked++;
    }
    if (head.seq !== lastSeq || head.hash !== prev) {
      const hint = head.seq < lastSeq ? ' (head is behind the notes: `bc ledger recover` re-attaches it if they are a valid continuation)' : '';
      problems.push({ type: 'head-mismatch', file: '.head', detail: `head says seq ${head.seq} / ${head.hash.slice(0, 10)}…, notes end at seq ${lastSeq} / ${prev.slice(0, 10)}…${hint}` });
    }
    let entries = [];
    try { entries = await fs.readdir(this.dir, { withFileTypes: true }); } catch { entries = []; }
    for (const ent of entries) {
      const name = ent.name;
      if (name.startsWith('.')) continue;
      if (ent.isDirectory() && /^\d{4}-\d{2}$/.test(name)) {
        let inner = [];
        try { inner = await fs.readdir(path.join(this.dir, name)); } catch { inner = []; }
        for (const fn of inner) {
          if (fn.startsWith('.') || FILE_RE.test(fn)) continue;
          problems.push({ type: 'foreign-file', file: `${name}/${fn}`, detail: 'not a ledger note; ignored', info: true });
        }
        continue;
      }
      if (FILE_RE.test(name) || name.toLowerCase().endsWith('.md')) continue;
      problems.push({ type: 'foreign-file', file: name, detail: 'not a ledger note; ignored', info: true });
    }
    return {
      ok: problems.every((p) => p.info),
      checked,
      head,
      computedHead: { seq: lastSeq, hash: prev },
      problems,
    };
  }

  /** Active keyword search over raw event text and metadata (the "search_context" path). */
  async search(query, { k = 10, kinds } = {}) {
    const terms = [...new Set(contentTokens(query))];
    const out = [];
    for (const ev of await this.list()) {
      if (ev.error || (kinds && !kinds.includes(ev.kind))) continue;
      const toks = new Set(contentTokens(`${ev.text} ${JSON.stringify(ev.meta ?? {})}`));
      let shared = 0;
      let sharedNumbers = 0;
      for (const t of terms) {
        if (toks.has(t)) {
          shared++;
          if (isNumberToken(t)) sharedNumbers++;
        }
      }
      if (shared) out.push({ event: ev, score: shared + sharedNumbers * 2, shared });
    }
    return out.sort((a, b) => b.score - a.score || b.event.seq - a.event.seq).slice(0, k);
  }
}

async function exists(dir, file) {
  try { await fs.access(path.join(dir, file)); return true; } catch { return false; }
}

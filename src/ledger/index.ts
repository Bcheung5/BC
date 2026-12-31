// @ts-nocheck — ported from the standalone ledger-tripwire core (zero-dependency, tested).
// The tripwire index: the parallel vector layer. Every ledger event that is
// allowed to be recalled gets a sparse embedding here; a query "vibrates"
// against all of them and the strongest ones become recall candidates.
//
// The index is a derived cache, never a source of truth: the ledger holds the
// raw text, and `syncFromLedger` / `replant` rebuild this file from it.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { STOPWORDS, atomicWriteFile, contentTokens, fnv1a, nowIso, readJsonFile, tokenize } from './util.js';

const K1 = 1.2;
const B = 0.75;
const r3 = (n) => Math.round(n * 1000) / 1000;
const r6 = (n) => Math.round(n * 1e6) / 1e6;

/** Cosine similarity of two L2-normalized sparse vectors. */
export function cosine(a, b) {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let s = 0;
  for (const [i, w] of small) {
    const o = large.get(i);
    if (o !== undefined) s += w * o;
  }
  return s;
}

/** 1 for a fresh event, falling towards `floor` with a half-life of `halfLifeDays`. */
export function decayFactor(ageDays, halfLifeDays, floor) {
  if (!halfLifeDays || halfLifeDays <= 0) return 1;
  const f = floor ?? 0.5;
  return f + (1 - f) * Math.pow(0.5, Math.max(0, ageDays) / halfLifeDays);
}

/** Hashes of adjacent content-word pairs ("eth perp"), used for phrase matching. */
function bigramHashes(tokens) {
  const out = [];
  for (let i = 0; i + 1 < tokens.length; i++) out.push(fnv1a(`${tokens[i]} ${tokens[i + 1]}`));
  return out;
}

export class TripwireIndex {
  constructor({ dir, embedder, concepts, config, now = () => new Date() }) {
    this.dir = dir;
    this.file = path.join(dir, 'index.json');
    this.stateFile = path.join(dir, 'state.json');
    this.embedder = embedder;
    this.concepts = concepts;
    this.config = config;
    this.now = now;
    this.excludeKinds = new Set(config.tripwire.excludeKinds ?? []);
    this.docs = [];
    this.byId = new Map();
    this.df = new Map();
    this.state = { byId: {} };
    this._loadedSig = null;
    this._headSeq = -1;
    this._headHash = null;
    this._dirty = false;
    this._stateDirty = false;
    this._timer = null;
    this._flushing = null;
    this._closed = false;
  }

  get signature() {
    return `v2|${this.embedder.signature}|concepts=${this.concepts.version()}`;
  }

  static async open({ dir, embedder, concepts, config, ledger, now }) {
    const index = new TripwireIndex({ dir, embedder, concepts, config, now });
    await fs.mkdir(dir, { recursive: true });
    index.state = (await readJsonFile(index.stateFile)) ?? { byId: {} };
    if (!index.state.byId || typeof index.state.byId !== 'object') index.state.byId = {};
    await index._load();
    if (ledger) await index.syncFromLedger(ledger);
    return index;
  }

  async _load() {
    const data = await readJsonFile(this.file);
    if (!data || !Array.isArray(data.docs)) return false;
    this.docs = [];
    this.byId.clear();
    this.df.clear();
    for (const [id, seq, ts, kind, regime, file, vec, tf, len, bg] of data.docs) {
      const doc = { id, seq, ts, kind, regime, file, vec: new Map(vec), tf: new Map(tf), len, bg: new Set(bg ?? []) };
      this.docs.push(doc);
      this.byId.set(id, doc);
    }
    this._rebuildDf();
    this._loadedSig = data.signature ?? null;
    this._headSeq = data.headSeq ?? -1;
    this._headHash = data.headHash ?? null;
    this._eventCount = data.eventCount;
    return true;
  }

  /**
   * Bring the index in line with the ledger. Fast path when the saved head
   * matches. If the embedder or concept registry changed, every event is
   * re-embedded (index migration).
   */
  async syncFromLedger(ledger, { force = false } = {}) {
    const head = await ledger.head();
    // Fast path: same embedder, same head, and the same number of notes on disk as last time
    // (a note deleted by hand leaves the head untouched, so the count is checked too).
    if (!force && this._loadedSig === this.signature && this._headSeq === head.seq && this._headHash === head.hash) {
      const onDisk = await ledger.eventFiles();
      if (onDisk.length === this._eventCount) return { synced: false, replanted: false, added: 0, removed: 0 };
    }
    const files = await ledger.eventFiles();
    const events = (await ledger.list()).filter((e) => !e.error);
    const replanted = this._loadedSig !== this.signature;
    if (replanted) {
      this.docs = [];
      this.byId.clear();
      this.df.clear();
    }
    // Notes that no longer exist in the ledger (quarantined, or removed by hand) leave the index.
    const live = new Set(events.map((e) => e.id));
    const stale = this.docs.filter((d) => !live.has(d.id));
    if (stale.length) {
      for (const d of stale) this.byId.delete(d.id);
      this.docs = this.docs.filter((d) => live.has(d.id));
    }
    const have = new Set(this.byId.keys());
    let added = 0;
    for (const ev of events) {
      if (!have.has(ev.id) && !this.excludeKinds.has(ev.kind)) {
        this._addDoc(ev);
        added++;
      }
    }
    const removed = stale.length;
    this.docs.sort((a, b) => a.seq - b.seq);
    this._rebuildDf();
    this._headSeq = head.seq;
    this._headHash = head.hash;
    this._eventCount = files.length;
    this._loadedSig = this.signature;
    if (added || removed || replanted) this._dirty = true;
    return { synced: true, replanted, added, removed };
  }

  /** Index one new event (skipped for excluded kinds). */
  plant(event) {
    if (this.excludeKinds.has(event.kind)) {
      this.noteHead(event);
      return false;
    }
    this._addDoc(event);
    this._headSeq = event.seq;
    this._headHash = event.hash;
    this._eventCount = (this._eventCount ?? 0) + 1;
    this._dirty = true;
    this.requestFlush();
    return true;
  }

  /** Record the ledger head for an event that is not indexed (excluded kinds). */
  noteHead(event) {
    if (event.seq >= this._headSeq) {
      this._headSeq = event.seq;
      this._headHash = event.hash;
      this._eventCount = (this._eventCount ?? 0) + 1;
      this._dirty = true;
      this.requestFlush();
    }
  }

  _addDoc(ev) {
    const text = ev.text;
    const vec = this.embedder.embed(text, this.concepts.features(text));
    const toks = tokenize(text);
    const tf = new Map();
    for (const t of toks) {
      const h = fnv1a(t);
      tf.set(h, (tf.get(h) || 0) + 1);
    }
    const bg = new Set(bigramHashes(toks.filter((t) => !STOPWORDS.has(t))));
    const doc = { id: ev.id, seq: ev.seq, ts: ev.ts, kind: ev.kind, regime: ev.regime, file: ev.file, vec, tf, len: toks.length, bg };
    this.docs.push(doc);
    this.byId.set(ev.id, doc);
    return doc;
  }

  _rebuildDf() {
    this.df.clear();
    for (const doc of this.docs) {
      for (const [t] of doc.tf) this.df.set(t, (this.df.get(t) || 0) + 1);
    }
  }

  _stats() {
    const N = this.docs.length || 1;
    let total = 0;
    for (const d of this.docs) total += d.len;
    return { N, avgdl: total / N || 1 };
  }

  _idf(term, N) {
    const n = this.df.get(term) || 0;
    return Math.log(1 + (N - n + 0.5) / (n + 0.5));
  }

  _sat(tf, len, avgdl) {
    return (tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / avgdl));
  }

  /**
   * Which tripwires does `queryText` set off? Candidates sorted by score.
   * Each carries a breakdown: `vector` (fuzzy meaning), `terms` (share of the
   * query's content words found), `phrase` (share of the query's word pairs
   * found), `regime`, `decay`, `use`, `archived`.
   */
  vibrate(queryText, { regime, k, floor, includeArchived = false, excludeIds = [] } = {}) {
    const c = this.config.tripwire;
    const kk = k ?? c.k;
    const ff = floor ?? c.floor;
    const content = contentTokens(queryText);
    const queryTerms = [...new Set(content.map(fnv1a))];
    const queryBigrams = [...new Set(bigramHashes(content))];
    if (!queryTerms.length) return [];
    const qvec = this.embedder.embed(queryText, this.concepts.features(queryText));
    const { N, avgdl } = this._stats();
    const excluded = new Set(excludeIds);
    const nowMs = this.now().getTime();
    const out = [];
    for (const d of this.docs) {
      if (excluded.has(d.id)) continue;
      const st = this.state.byId[d.id] ?? {};
      if (st.archived && !includeArchived) continue;

      // Share of the query's content words the note covers (a word mentioned once in a long
      // note counts for less). Plain coverage keeps the score stable whatever the corpus size.
      let covered = 0;
      for (const t of queryTerms) {
        const tf = d.tf.get(t);
        if (tf) covered += Math.min(1, this._sat(tf, d.len, avgdl));
      }
      const terms = Math.min(1, covered / queryTerms.length);
      const phrase = queryBigrams.length ? queryBigrams.filter((h) => d.bg.has(h)).length / queryBigrams.length : 0;
      const keyword = (1 - c.phraseWeight) * terms + c.phraseWeight * phrase;
      const vector = cosine(qvec, d.vec);

      let score = c.wVector * vector + c.wBm25 * keyword;
      let regimeBoost = 0;
      if (regime && regime !== 'unknown' && d.regime === regime) {
        regimeBoost = c.regimeBoost;
        score += regimeBoost;
      }
      const ageDays = (nowMs - Date.parse(d.ts)) / 86400000;
      const decay = decayFactor(ageDays, c.halfLifeDays, c.decayFloor);
      score *= decay;
      const use = c.useBoost ? c.useBoost * Math.min(1, (st.vibrations || 0) / 5) : 0;
      // Archived notes only compete when asked for explicitly, and rank a little below equally relevant live ones.
      const archivedPenalty = st.archived ? c.archivedPenalty : 0;
      score = (score + use) * (1 - archivedPenalty);
      if (score < ff) continue;
      out.push({
        id: d.id,
        seq: d.seq,
        ts: d.ts,
        kind: d.kind,
        regime: d.regime,
        score: r3(score),
        parts: { vector: r3(vector), terms: r3(terms), phrase: r3(phrase), keyword: r3(keyword), regime: r3(regimeBoost), decay: r3(decay), use: r3(use), archived: r3(archivedPenalty) },
      });
    }
    out.sort((a, b) => b.score - a.score || a.seq - b.seq);
    return out.slice(0, kk);
  }

  /** Events most similar in meaning to one event (used for LINKS.md and `lt related`). */
  related(id, { k = 3, minScore = 0.15 } = {}) {
    const doc = this.byId.get(id);
    if (!doc) return [];
    const out = [];
    for (const d of this.docs) {
      if (d.id === id) continue;
      const s = cosine(doc.vec, d.vec);
      if (s >= minScore) out.push({ id: d.id, seq: d.seq, kind: d.kind, ts: d.ts, score: r3(s) });
    }
    return out.sort((a, b) => b.score - a.score || a.seq - b.seq).slice(0, k);
  }

  /** Keyword-only ranking (classic BM25) over everything indexed, archived included. */
  search(queryText, { k = 10 } = {}) {
    const queryTerms = [...new Set(contentTokens(queryText).map(fnv1a))];
    if (!queryTerms.length) return [];
    const { N, avgdl } = this._stats();
    const out = [];
    for (const d of this.docs) {
      let s = 0;
      for (const t of queryTerms) {
        const tf = d.tf.get(t);
        if (tf) s += this._idf(t, N) * this._sat(tf, d.len, avgdl);
      }
      if (s > 0) out.push({ id: d.id, seq: d.seq, ts: d.ts, kind: d.kind, regime: d.regime, score: r3(s) });
    }
    return out.sort((a, b) => b.score - a.score || a.seq - b.seq).slice(0, k);
  }

  markVibrated(ids) {
    let changed = false;
    for (const id of ids) {
      const s = (this.state.byId[id] ??= {});
      s.vibrations = (s.vibrations || 0) + 1;
      s.lastVibratedAt = nowIso();
      changed = true;
    }
    if (changed) {
      this._stateDirty = true;
      this.requestFlush();
    }
  }

  setArchived(id, archived) {
    if (!this.byId.has(id)) throw new Error(`Unknown event id: ${id}`);
    const s = (this.state.byId[id] ??= {});
    s.archived = !!archived;
    this._stateDirty = true;
    this.requestFlush();
  }

  stats() {
    let archived = 0;
    for (const id of this.byId.keys()) if (this.state.byId[id]?.archived) archived++;
    return {
      docs: this.docs.length,
      archived,
      terms: this.df.size,
      signature: this.signature,
      headSeq: this._headSeq,
      dirty: this._dirty || this._stateDirty,
    };
  }

  requestFlush() {
    if (this._closed || this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flush().catch(() => {});
    }, 300);
    this._timer.unref?.();
  }

  /** Write anything pending now. Safe to call concurrently; later callers share the in-flight write. */
  async flush() {
    // After close() this index never writes again, not even when asked to: a late
    // caller (a daemon task outliving its vault) must not bring a deleted folder back.
    if (this._closed) {
      if (this._flushing) await this._flushing.catch(() => {});
      return;
    }
    if (this._flushing) return this._flushing;
    this._flushing = (async () => {
      if (this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
      await this._writeIfNeeded();
      // Something may have been marked dirty while we were writing: schedule one more pass.
      if (!this._closed && (this._dirty || this._stateDirty) && !this._timer) this.requestFlush();
    })();
    try {
      await this._flushing;
    } finally {
      this._flushing = null;
    }
  }

  /** Final write, then never write again (no timer can fire after this). */
  async close() {
    this._closed = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._flushing) await this._flushing.catch(() => {});
    await this._writeIfNeeded();
  }

  async _writeIfNeeded() {
    if (this._dirty) {
      const payload = {
        signature: this.signature,
        savedAt: nowIso(),
        headSeq: this._headSeq,
        headHash: this._headHash,
        eventCount: this._eventCount,
        docs: this.docs.map((d) => [d.id, d.seq, d.ts, d.kind, d.regime, d.file, [...d.vec].map(([i, w]) => [i, r6(w)]), [...d.tf], d.len, [...d.bg]]),
      };
      await atomicWriteFile(this.file, JSON.stringify(payload));
      this._dirty = false;
    }
    if (this._stateDirty) {
      await atomicWriteFile(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
      this._stateDirty = false;
    }
  }
}

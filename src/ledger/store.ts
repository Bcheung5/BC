// @ts-nocheck
// BC v2 hot derived index: ~/.bc/vault/index.sqlite (node:sqlite, WAL + FTS5).
//
// The SQLite file is a DERIVED CACHE, never a source of truth: every row can
// be rebuilt from the hash-chained Markdown notes under LEDGER/ (the runtime
// does exactly that when the index is missing, stale, or out of sync with the
// ledger head). Keeping it in WAL mode with a busy timeout lets the proxy,
// the CLI and a side-AI worker share one vault safely.
//
// Tables: meta, events (+ events_fts external-content FTS5), aliases, boxes,
// box_raw_seqs, decisions, augment_cache. Zero npm dependencies — node:sqlite
// ships with Node 22.5+ (built-in on Node 26).

import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = "2";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  session TEXT NOT NULL,
  msg_key TEXT,
  msg_n INTEGER,
  msg_id TEXT,
  text TEXT NOT NULL,
  meta_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session_kind ON events(session, kind, seq);
CREATE INDEX IF NOT EXISTS idx_events_key ON events(session, msg_key, msg_n);

CREATE TABLE IF NOT EXISTS aliases (
  session TEXT NOT NULL,
  bili_msg_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (session, bili_msg_id)
);

CREATE TABLE IF NOT EXISTS boxes (
  block_id TEXT PRIMARY KEY,
  session TEXT NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  topic TEXT,
  summary TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  from_seq INTEGER,
  to_seq INTEGER,
  dropped_json TEXT NOT NULL,
  sig TEXT NOT NULL,
  recalled INTEGER NOT NULL DEFAULT 0,
  embedding BLOB
);

CREATE TABLE IF NOT EXISTS box_raw_seqs (
  block_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (block_id, seq)
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  statement TEXT NOT NULL,
  status TEXT NOT NULL,
  source_seqs TEXT NOT NULL,
  superseded_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS augment_cache (
  session TEXT NOT NULL,
  msg_key TEXT NOT NULL,
  block TEXT NOT NULL,
  pages_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session, msg_key)
);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text,
  kind UNINDEXED,
  session UNINDEXED,
  content='events',
  content_rowid='seq',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text, kind, session) VALUES (new.seq, new.text, new.kind, new.session);
END;
CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, kind, session) VALUES ('delete', old.seq, old.text, old.kind, old.session);
END;
CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, kind, session) VALUES ('delete', old.seq, old.text, old.kind, old.session);
  INSERT INTO events_fts(rowid, text, kind, session) VALUES (new.seq, new.text, new.kind, new.session);
END;
`;

function parseJson(raw, fallback) {
  try {
    const v = JSON.parse(raw);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function rowToEvent(r) {
  return {
    seq: Number(r.seq),
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    regime: "unknown",
    meta: parseJson(r.meta_json, {}),
    text: r.text,
  };
}

/** Same shape as rowToEvent, from a return-arrays row [seq, id, ts, kind, text, meta_json]. */
function arrToEvent(r) {
  return {
    seq: Number(r[0]),
    id: r[1],
    ts: r[2],
    kind: r[3],
    regime: "unknown",
    meta: parseJson(r[5], {}),
    text: r[4],
  };
}

/** FTS5 MATCH expression: each token is quoted as its own phrase, OR'd together. */
function matchExpr(tokens) {
  const toks = [...new Set((tokens ?? []).map((t) => String(t ?? "").trim()).filter(Boolean))].slice(0, 24);
  if (!toks.length) return null;
  return toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

export class LedgerStore {
  constructor(db, file) {
    this.db = db;
    this.file = file;
    this._stmts = new Map();
    this._txDepth = 0;
    this.closed = false;
  }

  static open(file) {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(SCHEMA_SQL);
    const store = new LedgerStore(db, file);
    if (store.getMeta("schema") !== SCHEMA_VERSION) {
      // Unknown/old schema: clear the derived tables and let the runtime rebuild from LEDGER/.
      store.transaction(() => {
        store.clearEvents();
        store.clearAliases();
        store.clearBoxes();
        store.clearDecisions();
        store.setMeta("schema", SCHEMA_VERSION);
        store.setMeta("head_seq", "0");
        store.setMeta("head_hash", "");
      });
    }
    return store;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._stmts.clear();
    try { this.db.close(); } catch { /* already closed */ }
  }

  _stmt(sql) {
    let s = this._stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this._stmts.set(sql, s);
    }
    return s;
  }

  /** Statement that returns rows as arrays instead of objects (much faster for 20k-row scans on node:sqlite). */
  _stmtArr(sql) {
    let s = this._stmts.get(sql + "\0arr");
    if (!s) {
      s = this.db.prepare(sql);
      if (typeof s.setReturnArrays === "function") s.setReturnArrays(true);
      this._stmts.set(sql + "\0arr", s);
    }
    return s;
  }

  _run(sql, ...args) { return this._stmt(sql).run(...args); }
  _get(sql, ...args) { return this._stmt(sql).get(...args); }
  _all(sql, ...args) { return this._stmt(sql).all(...args); }

  /** Run a synchronous function inside one write transaction (nested calls join the outer one). */
  transaction(fn) {
    if (this._txDepth > 0) {
      this._txDepth++;
      try { return fn(); } finally { this._txDepth--; }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this._txDepth = 1;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    } finally {
      this._txDepth = 0;
    }
  }

  // ------------------------------------------------------------------- meta

  getMeta(key) {
    const r = this._get("SELECT value FROM meta WHERE key = ?", String(key));
    return r ? r.value : null;
  }

  setMeta(key, value) {
    this._run(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(key),
      String(value ?? ""),
    );
  }

  // ----------------------------------------------------------------- events

  upsertEvent(ev) {
    const m = ev.meta ?? {};
    const session = typeof m.session === "string" ? m.session : "";
    const msgKey = typeof m.key === "string" ? m.key : null;
    const msgN = Number.isInteger(m.n) ? m.n : null;
    const msgId = typeof m.msgId === "string" && m.msgId ? m.msgId : null;
    this._run(
      `INSERT INTO events(seq, id, ts, kind, session, msg_key, msg_n, msg_id, text, meta_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(seq) DO UPDATE SET
         id = excluded.id, ts = excluded.ts, kind = excluded.kind, session = excluded.session,
         msg_key = excluded.msg_key, msg_n = excluded.msg_n, msg_id = excluded.msg_id,
         text = excluded.text, meta_json = excluded.meta_json`,
      Number(ev.seq),
      String(ev.id ?? ""),
      String(ev.ts ?? ""),
      String(ev.kind ?? ""),
      session,
      msgKey,
      msgN,
      msgId,
      String(ev.text ?? ""),
      JSON.stringify(m),
    );
  }

  clearEvents() {
    this._run("DELETE FROM events");
  }

  countEvents() {
    const r = this._get("SELECT COUNT(*) AS c FROM events");
    return Number(r?.c ?? 0);
  }

  maxSeq() {
    const r = this._get("SELECT COALESCE(MAX(seq), 0) AS m FROM events");
    return Number(r?.m ?? 0);
  }

  getEvent(seq) {
    const r = this._get("SELECT seq, id, ts, kind, text, meta_json FROM events WHERE seq = ?", Number(seq));
    return r ? rowToEvent(r) : null;
  }

  allEvents() {
    const st = this._stmtArr("SELECT seq, id, ts, kind, text, meta_json FROM events ORDER BY seq");
    if (typeof (st as any).setReturnArrays === "function") return st.all().map(arrToEvent);
    return this._all("SELECT seq, id, ts, kind, text, meta_json FROM events ORDER BY seq").map(rowToEvent);
  }

  eventsSince(seq) {
    const st = this._stmtArr("SELECT seq, id, ts, kind, text, meta_json FROM events WHERE seq > ? ORDER BY seq");
    if (typeof (st as any).setReturnArrays === "function") return st.all(Number(seq)).map(arrToEvent);
    return this._all("SELECT seq, id, ts, kind, text, meta_json FROM events WHERE seq > ? ORDER BY seq", Number(seq)).map(rowToEvent);
  }

  /** Message rows of one session, for the runtime's lazy occurrence index (captured / seqByKey). */
  sessionMessageRows(session) {
    const sql = "SELECT msg_key, msg_n, seq FROM events WHERE session = ? AND msg_key IS NOT NULL ORDER BY seq";
    const st = this._stmtArr(sql);
    if (typeof (st as any).setReturnArrays === "function") {
      return st.all(String(session)).map((r) => ({ key: r[0], n: r[1], seq: r[2] }));
    }
    return this._all(sql, String(session)).map((r) => ({ key: r.msg_key, n: r.msg_n, seq: r.seq }));
  }

  /**
   * FTS5 search over raw event text. `tokens` is an explicit list of search
   * terms (already chosen by the caller); returns rows ordered best-first with
   * the raw (negative, lower = better) bm25 rank.
   */
  searchEventsFts(tokens, { kinds = null, session = null, limit = 20 } = {}) {
    const expr = matchExpr(tokens);
    if (!expr) return [];
    let sql =
      "SELECT e.seq AS seq, e.kind AS kind, e.session AS session, bm25(events_fts) AS rank " +
      "FROM events_fts JOIN events e ON e.seq = events_fts.rowid WHERE events_fts MATCH ?";
    const params = [expr];
    if (Array.isArray(kinds) && kinds.length) {
      sql += ` AND e.kind IN (${kinds.map(() => "?").join(",")})`;
      params.push(...kinds);
    }
    if (session) {
      sql += " AND e.session = ?";
      params.push(session);
    }
    sql += " ORDER BY rank LIMIT ?";
    params.push(Math.max(1, Math.min(500, Number(limit) || 20)));
    return this._all(sql, ...params);
  }

  /** FTS5 box matches: the box's latest summary event joined back to its block_id. */
  searchBoxesFts(tokens) {
    const expr = matchExpr(tokens);
    if (!expr) return [];
    return this._all(
      `SELECT b.block_id AS blockId, bm25(events_fts) AS rank
       FROM events_fts JOIN boxes b ON b.seq = events_fts.rowid
       WHERE events_fts MATCH ? ORDER BY rank LIMIT 200`,
      expr,
    );
  }

  // ---------------------------------------------------------------- aliases

  setAlias(session, biliMsgId, seq) {
    this._run(
      "INSERT INTO aliases(session, bili_msg_id, seq) VALUES (?, ?, ?) ON CONFLICT(session, bili_msg_id) DO UPDATE SET seq = excluded.seq",
      String(session),
      String(biliMsgId),
      Number(seq),
    );
  }

  aliasMap() {
    const out = new Map();
    for (const r of this._all("SELECT session, bili_msg_id, seq FROM aliases")) {
      out.set(`${r.session}\0${r.bili_msg_id}`, Number(r.seq));
    }
    return out;
  }

  clearAliases() { this._run("DELETE FROM aliases"); }

  countAliases() {
    const r = this._get("SELECT COUNT(*) AS c FROM aliases");
    return Number(r?.c ?? 0);
  }

  pruneAliases(max = 200000) {
    this._run(
      "DELETE FROM aliases WHERE rowid NOT IN (SELECT rowid FROM aliases ORDER BY rowid DESC LIMIT ?)",
      Math.max(1, Math.floor(max)),
    );
  }

  // ------------------------------------------------------------------ boxes

  upsertBox(doc) {
    this.transaction(() => {
      const dropped = JSON.stringify(Array.isArray(doc.dropped) ? doc.dropped : []);
      this._run(
        `INSERT INTO boxes(block_id, session, seq, title, topic, summary, active, created_at, from_seq, to_seq, dropped_json, sig, recalled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(block_id) DO UPDATE SET
           session = excluded.session, seq = excluded.seq, title = excluded.title, topic = excluded.topic,
           summary = excluded.summary, active = excluded.active, created_at = excluded.created_at,
           from_seq = excluded.from_seq, to_seq = excluded.to_seq, dropped_json = excluded.dropped_json,
           sig = excluded.sig, recalled = MAX(boxes.recalled, excluded.recalled),
           embedding = CASE WHEN boxes.sig = excluded.sig THEN boxes.embedding ELSE NULL END`,
        String(doc.blockId),
        String(doc.session ?? ""),
        Number.isInteger(doc.seq) ? doc.seq : 0,
        String(doc.title ?? ""),
        typeof doc.topic === "string" ? doc.topic : null,
        String(doc.summary ?? ""),
        doc.active === false ? 0 : 1,
        Number.isFinite(doc.createdAt) ? Math.floor(doc.createdAt) : 0,
        Number.isInteger(doc.from) ? doc.from : null,
        Number.isInteger(doc.to) ? doc.to : null,
        dropped,
        String(doc.sig ?? ""),
        Number.isInteger(doc.recalled) ? doc.recalled : 0,
      );
      this._run("DELETE FROM box_raw_seqs WHERE block_id = ?", String(doc.blockId));
      const ins = this._stmt("INSERT OR IGNORE INTO box_raw_seqs(block_id, seq) VALUES (?, ?)");
      for (const s of doc.rawSeqs ?? []) {
        if (Number.isInteger(s)) ins.run(String(doc.blockId), s);
      }
    });
  }

  allBoxes() {
    const rawBy = new Map();
    for (const r of this._all("SELECT block_id, seq FROM box_raw_seqs ORDER BY block_id, seq")) {
      if (!rawBy.has(r.block_id)) rawBy.set(r.block_id, []);
      rawBy.get(r.block_id).push(Number(r.seq));
    }
    const rows = this._all(
      "SELECT block_id, session, seq, title, topic, summary, active, created_at, from_seq, to_seq, dropped_json, sig, recalled, embedding FROM boxes ORDER BY created_at, seq",
    );
    return rows.map((r) => ({
      blockId: r.block_id,
      session: r.session,
      seq: Number(r.seq),
      title: r.title,
      topic: r.topic ?? "",
      summary: r.summary,
      active: Number(r.active) !== 0,
      createdAt: Number(r.created_at),
      from: r.from_seq === null || r.from_seq === undefined ? null : Number(r.from_seq),
      to: r.to_seq === null || r.to_seq === undefined ? null : Number(r.to_seq),
      dropped: parseJson(r.dropped_json, []),
      sig: r.sig,
      recalled: Number(r.recalled),
      rawSeqs: rawBy.get(r.block_id) ?? [],
      embedding: r.embedding ?? null,
    }));
  }

  savedBoxEmbedding(blockId) {
    const r = this._get("SELECT embedding FROM boxes WHERE block_id = ?", String(blockId));
    return r?.embedding ?? null;
  }

  setBoxEmbedding(blockId, buf) {
    this._run("UPDATE boxes SET embedding = ? WHERE block_id = ?", buf ?? null, String(blockId));
  }

  incrementRecalled(blockId) {
    this._run("UPDATE boxes SET recalled = recalled + 1 WHERE block_id = ?", String(blockId));
  }

  clearBoxes() {
    this._run("DELETE FROM box_raw_seqs");
    this._run("DELETE FROM boxes");
  }

  countBoxes() {
    const r = this._get("SELECT COUNT(*) AS c FROM boxes");
    return Number(r?.c ?? 0);
  }

  // -------------------------------------------------------------- decisions

  upsertDecision(d) {
    const sourceSeqs = JSON.stringify(Array.isArray(d.sourceSeqs) ? d.sourceSeqs.filter((x) => Number.isInteger(x)) : []);
    this._run(
      `INSERT INTO decisions(id, topic, statement, status, source_seqs, superseded_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         topic = excluded.topic, statement = excluded.statement, status = excluded.status,
         source_seqs = excluded.source_seqs, superseded_by = excluded.superseded_by, updated_at = excluded.updated_at`,
      String(d.id),
      String(d.topic ?? ""),
      String(d.statement ?? ""),
      String(d.status ?? "active"),
      sourceSeqs,
      typeof d.supersededBy === "string" ? d.supersededBy : null,
      Number.isFinite(d.updatedAt) ? Math.floor(d.updatedAt) : Date.now(),
    );
  }

  allDecisions() {
    return this._all("SELECT id, topic, statement, status, source_seqs, superseded_by, updated_at FROM decisions ORDER BY updated_at DESC, id").map((r) => ({
      id: r.id,
      topic: r.topic,
      statement: r.statement,
      status: r.status,
      sourceSeqs: parseJson(r.source_seqs, []),
      supersededBy: r.superseded_by ?? null,
      updatedAt: Number(r.updated_at),
    }));
  }

  getDecision(id) {
    const r = this._get("SELECT id, topic, statement, status, source_seqs, superseded_by, updated_at FROM decisions WHERE id = ?", String(id));
    if (!r) return null;
    return {
      id: r.id,
      topic: r.topic,
      statement: r.statement,
      status: r.status,
      sourceSeqs: parseJson(r.source_seqs, []),
      supersededBy: r.superseded_by ?? null,
      updatedAt: Number(r.updated_at),
    };
  }

  clearDecisions() { this._run("DELETE FROM decisions"); }

  /** Count raw user/assistant messages newer than `afterSeq` (Archivist pending batch size). */
  countArchivistPending(afterSeq) {
    const r = this._get(
      "SELECT COUNT(*) AS c FROM events WHERE seq > ? AND (kind = 'user_message' OR kind = 'assistant_message')",
      Number(afterSeq) || 0,
    );
    return Number(r?.c ?? 0);
  }

  // ----------------------------------------------------------- augment cache

  sessionAugment(session) {
    const out = {};
    const rows = this._all(
      "SELECT msg_key, block, pages_json, created_at FROM augment_cache WHERE session = ?",
      String(session),
    );
    for (const r of rows) {
      out[r.msg_key] = {
        block: r.block,
        pages: parseJson(r.pages_json, []),
        at: new Date(Number(r.created_at)).toISOString(),
      };
    }
    return out;
  }

  getAugment(session, msgKey) {
    const r = this._get(
      "SELECT block, pages_json, created_at FROM augment_cache WHERE session = ? AND msg_key = ?",
      String(session),
      String(msgKey),
    );
    if (!r) return null;
    return { block: r.block, pages: parseJson(r.pages_json, []), at: new Date(Number(r.created_at)).toISOString() };
  }

  putAugment(session, msgKey, block, pages, createdAt) {
    this._run(
      `INSERT INTO augment_cache(session, msg_key, block, pages_json, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session, msg_key) DO UPDATE SET block = excluded.block, pages_json = excluded.pages_json, created_at = excluded.created_at`,
      String(session),
      String(msgKey),
      String(block),
      JSON.stringify(Array.isArray(pages) ? pages : []),
      Number.isFinite(createdAt) ? Math.floor(createdAt) : Date.now(),
    );
  }

  pruneAugment(max = 2000) {
    this._run(
      "DELETE FROM augment_cache WHERE rowid NOT IN (SELECT rowid FROM augment_cache ORDER BY created_at DESC, rowid DESC LIMIT ?)",
      Math.max(1, Math.floor(max)),
    );
  }

  clearAugment() { this._run("DELETE FROM augment_cache"); }

  countAugment() {
    const r = this._get("SELECT COUNT(*) AS c FROM augment_cache");
    return Number(r?.c ?? 0);
  }
}

export const STORE_SCHEMA_VERSION = SCHEMA_VERSION;

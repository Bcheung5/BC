// @ts-nocheck
// BC v2 Phase 3 — the background Archivist ("5-star file maintenance").
//
// A dedicated side-AI (OpenAI-compatible /chat/completions, e.g. LM Studio or a
// cloud model) reads ONLY the new raw user/assistant messages since
// `archivist_cursor_seq` plus the active decisions, and returns a strict
// JSON *patch* (new_decisions / supersede / box_rollup) — never a full rewrite.
//
// Deterministic code checks the patch before anything is written:
//   1. citations — every source_seqs entry must be a ledger number from this batch
//   2. figures   — every number/percentage/path/error in a statement must appear
//                  verbatim in the cited raw message(s)
//   3. no silent deletions — supersede must name an existing ACTIVE decision id
//   4. retry once with the exact validator error; on a second failure the batch
//      is quarantined to archivist-errors.jsonl and the cursor is NOT advanced.
//
// After a validated pass: decision events are appended to the hash-chained
// ledger (rebuildable), STATE.md is re-rendered deterministically from the
// active decisions, and (optionally) LEDGER + STATE.md are committed to a git
// repo inside the vault with message "bc: consolidate up to #<seq>".

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { autoTitle, droppedFigures, needleTokens } from "./runtime.js";
import { atomicWriteFile, nowIso, sha256hex } from "./util.js";

export const ARCHIVIST_CURSOR_KEY = "archivist_cursor_seq";
export const ARCHIVIST_ERRORS_FILE = "archivist-errors.jsonl";
export const STATE_FILE = "STATE.md";

export function archivistConfigured(opts): boolean {
  const a = opts?.archivist;
  return !!(a && a.enabled && a.baseUrl && a.model);
}

export function readArchivistCursor(rt): number {
  return Number(rt.store.getMeta(ARCHIVIST_CURSOR_KEY) || 0);
}

/** Active decisions, deterministically ordered (topic, updated_at DESC, id). */
export function activeDecisions(rt) {
  return [...rt.decisions.values()]
    .filter((d) => d.status === "active")
    .sort((a, b) => {
      if (a.topic !== b.topic) return a.topic < b.topic ? -1 : 1;
      if ((b.updatedAt ?? 0) !== (a.updatedAt ?? 0)) return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
}

/**
 * Collect the next batch: raw user/assistant messages with seq > cursor, at most
 * maxBatchMessages / maxBatchChars. Returns null when there is nothing new.
 */
export async function collectArchivistBatch(rt, opts) {
  const a = opts.archivist;
  await rt._syncHead();
  const cursor = readArchivistCursor(rt);
  const events = [];
  let chars = 0;
  for (const ev of rt.events) {
    if (ev.seq <= cursor) continue;
    if (ev.kind !== "user_message" && ev.kind !== "assistant_message") continue;
    if (events.length >= a.maxBatchMessages) break;
    const raw = String(ev.text ?? "");
    if (events.length > 0 && chars + raw.length > a.maxBatchChars) break;
    let clipped = raw;
    if (clipped.length > a.maxBatchChars) {
      clipped = clipped.slice(0, Math.max(0, a.maxBatchChars - 30)) + ` …[+${raw.length - a.maxBatchChars} chars]`;
    }
    events.push({
      seq: ev.seq,
      kind: ev.kind,
      role: ev.kind === "user_message" ? "user" : "assistant",
      session: typeof ev.meta?.session === "string" ? ev.meta.session : "",
      ts: ev.ts,
      text: clipped,
      raw,
    });
    chars += clipped.length;
    if (chars >= a.maxBatchChars) break;
  }
  if (!events.length) return null;
  const last = events[events.length - 1];
  return {
    fromSeq: cursor,
    toSeq: last.seq,
    events,
    seqSet: new Set(events.map((e) => e.seq)),
    rawBySeq: new Map(events.map((e) => [e.seq, e.raw])),
    session: last.session || "default",
  };
}

// --------------------------------------------------------------------- prompt

export const ARCHIVIST_SYSTEM_PROMPT = `You are BC's Archivist, the background memory maintainer for a long-running project chat.
You receive (1) the list of currently ACTIVE decisions and (2) a batch of NEW raw chat messages with their ledger numbers (#seq).
Extract only durable, decision-grade information: rules, preferences, constraints, specs, architecture decisions, figures and file paths that will matter for future work. Ignore chit-chat, questions, and transient tool noise.
Never rewrite or restate the whole project state. Reply with ONLY a JSON patch object — no prose, no markdown fences.

JSON schema:
{
  "new_decisions": [ { "topic": "<short topic>", "statement": "<concise, self-contained decision, max 300 chars>", "source_seqs": [<seq>, ...] } ],
  "supersede": [ { "old_id": "<dec_XXXXX from ACTIVE DECISIONS>", "new_statement": "<concise replacement>", "source_seqs": [<seq>, ...] } ],
  "box_rollup": { "title": "<short title>", "summary": "<2-4 sentence summary of what happened in this batch>", "source_seqs": [<seq>, ...] } | null
}

Hard rules (a deterministic validator rejects violations and asks you to retry):
1. Every source_seqs entry MUST be a ledger number shown in this batch. Never invent or cite numbers from outside the batch.
2. Every number, percentage, date/time, file path, and error code you write in a statement MUST appear VERBATIM in the raw text of one of the messages you cite in source_seqs. Do not compute, round, or paraphrase figures.
3. Only supersede when a new message clearly replaces or changes an existing ACTIVE decision. Name its old_id and cite the message(s) where the change is decided.
4. Do not delete decisions; omit what did not change.
5. If nothing durable happened in this batch, return {"new_decisions":[],"supersede":[],"box_rollup":null}.`;

export function buildArchivistMessages(batch, active): Array<{ role: string; content: string }> {
  const lines = [];
  if (!active.length) lines.push("(none yet)");
  const maxActive = 120;
  for (const d of active.slice(0, maxActive)) {
    const stmt = String(d.statement ?? "").replace(/\s+/g, " ").trim();
    const src = (d.sourceSeqs ?? []).length ? ` [source ${d.sourceSeqs.map((s) => `#${s}`).join(", ")}]` : "";
    lines.push(`${d.id} | ${d.topic} | ${stmt.slice(0, 240)}${src}`);
  }
  if (active.length > maxActive) lines.push(`(+${active.length - maxActive} more active decisions not shown)`);
  const msgLines = [];
  for (const ev of batch.events) {
    msgLines.push(`#${ev.seq} [${ev.role}] (${ev.ts})`);
    msgLines.push(ev.text);
    msgLines.push("");
  }
  const user = [
    "ACTIVE DECISIONS (id | topic | statement):",
    ...lines,
    "",
    `NEW MESSAGES (batch #${batch.fromSeq + 1}..#${batch.toSeq}; use these #seq numbers in source_seqs):`,
    ...msgLines,
    "Return the JSON patch now.",
  ].join("\n");
  return [
    { role: "system", content: ARCHIVIST_SYSTEM_PROMPT },
    { role: "user", content: user },
  ];
}

// --------------------------------------------------------------- model + parse

/** Default side-AI transport: OpenAI-compatible POST /chat/completions. */
export async function callArchivistModel({ opts, messages }) {
  const a = opts.archivist;
  const key = a.apiKeyEnv ? process.env[a.apiKeyEnv] ?? "" : "";
  const res = await fetch(`${a.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: a.model, messages, temperature: 0, max_tokens: a.maxTokens, stream: false }),
    signal: AbortSignal.timeout(a.timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`archivist model HTTP ${res.status}: ${String(detail).slice(0, 300)}`);
  }
  const data = await res.json();
  const msg = data?.choices?.[0]?.message ?? {};
  const content = typeof msg.content === "string"
    ? msg.content
    : Array.isArray(msg.content)
      ? msg.content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("")
      : "";
  const reasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content : "";
  return content.trim() ? content : reasoning;
}

/** Parse a model reply into a JSON object (tolerates code fences / brief prose around the object). */
export function parseArchivistPatch(raw) {
  let s = String(raw ?? "").trim();
  if (!s) throw new Error("empty model response");
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  if (!s.startsWith("{")) {
    const start = s.indexOf("{");
    const end = s.lastIndexOf("}");
    if (start >= 0 && end > start) s = s.slice(start, end + 1);
  }
  let obj;
  try {
    obj = JSON.parse(s);
  } catch (err) {
    throw new Error(`response is not valid JSON (${err.message})`);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("patch must be a JSON object");
  return obj;
}

// ------------------------------------------------------------------- validator

/** Numbers, percentages, dates/times, file paths and error codes in a statement (lowercased). */
export function figuresInStatement(statement): string[] {
  return [...new Set(needleTokens(String(statement ?? "")).map((t) => t.toLowerCase()))];
}

const norm = (s: unknown): string => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Deterministic verification gate. Returns { ok, errors, clean } — `clean` is
 * the deduped, validated patch (only valid entries).
 */
export function validateArchivistPatch(patch, { batch, decisions }) {
  const errors = [];
  const clean = { new_decisions: [], supersede: [], box_rollup: null };
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, errors: ["patch must be a JSON object"], clean };
  }
  const allowedTop = new Set(["new_decisions", "supersede", "box_rollup"]);
  for (const k of Object.keys(patch)) {
    if (!allowedTop.has(k)) errors.push(`unknown top-level key "${k}" (allowed: new_decisions, supersede, box_rollup)`);
  }
  const rawNew = patch.new_decisions === undefined || patch.new_decisions === null ? [] : patch.new_decisions;
  const rawSup = patch.supersede === undefined || patch.supersede === null ? [] : patch.supersede;
  if (!Array.isArray(rawNew)) errors.push("new_decisions must be an array");
  if (!Array.isArray(rawSup)) errors.push("supersede must be an array");

  const available = [...batch.seqSet].sort((a, b) => a - b);
  const checkSources = (seqs, label): number[] => {
    if (!Array.isArray(seqs) || !seqs.length) {
      errors.push(`${label}: source_seqs must be a non-empty array of ledger numbers from this batch`);
      return [];
    }
    const out = [];
    for (const s of seqs) {
      if (!Number.isInteger(s)) {
        errors.push(`${label}: source_seqs contains a non-integer ${JSON.stringify(s)}`);
        continue;
      }
      if (!batch.seqSet.has(s)) {
        errors.push(`${label}: source_seqs cites #${s}, which is not in this batch (available: ${available.slice(0, 16).join(", ")}${available.length > 16 ? ", …" : ""})`);
        continue;
      }
      if (!out.includes(s)) out.push(s);
    }
    return out;
  };
  const checkFigures = (text, seqs, label) => {
    if (!seqs.length) return;
    const rawText = seqs.map((s) => batch.rawBySeq.get(s) ?? "").join("\n").toLowerCase();
    for (const fig of figuresInStatement(text)) {
      if (!rawText.includes(fig)) {
        errors.push(`${label}: figure "${fig}" is not present verbatim in the cited source message(s) ${seqs.map((s) => `#${s}`).join(", ")}`);
      }
    }
  };

  if (Array.isArray(rawNew)) {
    rawNew.forEach((nd, i) => {
      const label = `new_decisions[${i}]`;
      if (!nd || typeof nd !== "object" || Array.isArray(nd)) {
        errors.push(`${label}: must be an object`);
        return;
      }
      const topic = typeof nd.topic === "string" && nd.topic.trim() ? nd.topic.trim().slice(0, 64) : "";
      if (!topic) errors.push(`${label}: topic must be a non-empty string`);
      const statement = typeof nd.statement === "string" ? nd.statement.replace(/\s+/g, " ").trim() : "";
      if (!statement) errors.push(`${label}: statement must be a non-empty string`);
      else if (statement.length > 500) errors.push(`${label}: statement is too long (${statement.length} chars, max 500)`);
      const seqs = checkSources(nd.source_seqs, label);
      if (statement && seqs.length) checkFigures(statement, seqs, label);
      if (topic && statement && seqs.length) {
        const dupActive = [...decisions.values()].some((d) => d.status === "active" && norm(d.topic) === norm(topic) && norm(d.statement) === norm(statement));
        const dupPatch = clean.new_decisions.some((x) => norm(x.topic) === norm(topic) && norm(x.statement) === norm(statement));
        if (!dupActive && !dupPatch) clean.new_decisions.push({ topic, statement, source_seqs: seqs });
      }
    });
  }

  if (Array.isArray(rawSup)) {
    const seenOld = new Set();
    rawSup.forEach((sp, i) => {
      const label = `supersede[${i}]`;
      if (!sp || typeof sp !== "object" || Array.isArray(sp)) {
        errors.push(`${label}: must be an object`);
        return;
      }
      const oldId = typeof sp.old_id === "string" ? sp.old_id.trim() : "";
      const old = oldId ? decisions.get(oldId) : null;
      if (!oldId) errors.push(`${label}: old_id is required`);
      else if (!old) errors.push(`${label}: old_id "${oldId}" does not exist (name an ACTIVE decision from the list)`);
      else if (old.status !== "active") errors.push(`${label}: old_id "${oldId}" is not active (status ${old.status})`);
      if (oldId && seenOld.has(oldId)) errors.push(`${label}: old_id "${oldId}" is superseded more than once in this patch`);
      const newStatement = typeof sp.new_statement === "string" ? sp.new_statement.replace(/\s+/g, " ").trim() : "";
      if (!newStatement) errors.push(`${label}: new_statement must be a non-empty string`);
      else if (newStatement.length > 500) errors.push(`${label}: new_statement is too long (${newStatement.length} chars, max 500)`);
      const seqs = checkSources(sp.source_seqs, label);
      if (newStatement && seqs.length) checkFigures(newStatement, seqs, label);
      if (old && old.status === "active" && newStatement && seqs.length && !seenOld.has(oldId)) {
        seenOld.add(oldId);
        clean.supersede.push({ old_id: oldId, new_statement: newStatement, source_seqs: seqs, topic: old.topic });
      }
    });
  }

  const br = patch.box_rollup;
  if (br !== undefined && br !== null) {
    if (typeof br !== "object" || Array.isArray(br)) {
      errors.push("box_rollup must be an object or null");
    } else {
      const allowedR = new Set(["title", "summary", "source_seqs"]);
      for (const k of Object.keys(br)) if (!allowedR.has(k)) errors.push(`box_rollup: unknown key "${k}"`);
      const title = typeof br.title === "string" ? br.title.replace(/\s+/g, " ").trim() : "";
      const summary = typeof br.summary === "string" ? br.summary.trim() : "";
      if (!title) errors.push("box_rollup: title must be a non-empty string");
      else if (title.length > 160) errors.push(`box_rollup: title is too long (${title.length} chars, max 160)`);
      if (!summary) errors.push("box_rollup: summary must be a non-empty string");
      else if (summary.length > 1600) errors.push(`box_rollup: summary is too long (${summary.length} chars, max 1600)`);
      const seqs = checkSources(br.source_seqs, "box_rollup");
      if (summary && seqs.length) checkFigures(summary, seqs, "box_rollup");
      if (title && summary && seqs.length) clean.box_rollup = { title, summary, source_seqs: seqs };
    }
  }
  return { ok: errors.length === 0, errors, clean };
}

// ---------------------------------------------------------------------- apply

async function applyArchivistPatch(rt, batch, clean, reason) {
  const now = Date.now();
  let maxExisting = 0;
  for (const id of rt.decisions.keys()) {
    const m = /^dec_(\d+)$/.exec(id);
    if (m) maxExisting = Math.max(maxExisting, Number(m[1]));
  }
  let counter = Math.max(Number(rt.store.getMeta("decision_counter") || 0), maxExisting);
  const newId = () => `dec_${String(++counter).padStart(5, "0")}`;
  const session = batch.session || "default";
  let newDecisions = 0;
  let superseded = 0;
  let rollup = null;

  for (const nd of clean.new_decisions) {
    const id = newId();
    await rt._append("decision", nd.statement, {
      session, op: "new", decisionId: id, topic: nd.topic, statement: nd.statement,
      sourceSeqs: nd.source_seqs, status: "active", updatedAt: now, archivist: true, reason,
    });
    newDecisions++;
  }
  for (const sp of clean.supersede) {
    const old = rt.decisions.get(sp.old_id);
    if (!old || old.status !== "active") continue;
    const id = newId();
    await rt._append("decision", sp.new_statement, {
      session, op: "supersede", oldId: sp.old_id, decisionId: id, topic: old.topic, statement: sp.new_statement,
      sourceSeqs: sp.source_seqs, status: "active", updatedAt: now, archivist: true, reason,
    });
    superseded++;
  }
  if (clean.box_rollup) {
    const r = clean.box_rollup;
    const seqs = [...r.source_seqs].sort((a, b) => a - b);
    const blockId = `rollup-${seqs[0]}-${seqs[seqs.length - 1]}`;
    if (!rt.boxes.has(blockId)) {
      const rawTexts = seqs.map((s) => batch.rawBySeq.get(s) ?? rt.eventBySeq.get(s)?.text ?? "").join("\n");
      const dropped = droppedFigures(rawTexts, r.summary);
      const title = r.title || autoTitle(r.summary);
      await rt._append("box", r.summary, {
        session, blockId, tier: null, topic: r.title, title, active: true, createdAt: now,
        rawSeqs: seqs, from: seqs[0], to: seqs[seqs.length - 1], msgCount: seqs.length,
        dropped, sig: sha256hex(`${r.summary}\0archivist`).slice(0, 16), archivist: true, reason,
      });
      rollup = blockId;
    }
  }
  rt.store.setMeta("decision_counter", String(counter));
  rt.store.setMeta(ARCHIVIST_CURSOR_KEY, String(batch.toSeq));
  rt.store.setMeta("archivist_last_run", new Date(now).toISOString());
  return { newDecisions, superseded, rollup };
}

// --------------------------------------------------------- STATE.md + auto-git

/** Deterministic STATE.md content, rendered from the active (and superseded) decisions. */
export function renderStateMarkdown(rt): string {
  const cursor = readArchivistCursor(rt);
  const active = activeDecisions(rt);
  const lines = [
    "# BC project state",
    "",
    "> Generated from the ledger by BC's Archivist. Do not hand-edit; the ledger is the source of truth.",
    `> Consolidated up to ledger #${cursor}.`,
    "",
  ];
  if (!active.length) {
    lines.push("_No active decisions recorded yet._", "");
  } else {
    let topic = null;
    for (const d of active) {
      if (d.topic !== topic) {
        if (topic !== null) lines.push("");
        topic = d.topic;
        lines.push(`## ${topic}`, "");
      }
      const stmt = String(d.statement ?? "").replace(/\s+/g, " ").trim();
      const src = (d.sourceSeqs ?? []).length ? ` _(source ${d.sourceSeqs.map((s) => `#${s}`).join(", ")})_` : "";
      lines.push(`- ${stmt} — \`${d.id}\`${src}`);
    }
    lines.push("");
  }
  const superseded = [...rt.decisions.values()]
    .filter((d) => d.status === "superseded")
    .sort((a, b) => ((a.updatedAt ?? 0) - (b.updatedAt ?? 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (superseded.length) {
    lines.push("## Superseded", "");
    for (const d of superseded) {
      lines.push(`- ~~${String(d.statement ?? "").replace(/\s+/g, " ").trim()}~~ — \`${d.id}\` → \`${d.supersededBy ?? "?"}\``);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export async function writeStateFile(rt) {
  const md = renderStateMarkdown(rt);
  const file = path.join(rt.vault, STATE_FILE);
  await atomicWriteFile(file, md);
  return { file, chars: md.length };
}

async function runGit(vault, args) {
  return await new Promise((resolve) => {
    execFile("git", ["-C", vault, ...args], { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: err ? String(err.message ?? err) : null });
    });
  });
}

/** Commit LEDGER + STATE.md to a git repo inside the vault (initialising one on first use). */
export async function gitCommitVault(rt, seq) {
  const vault = rt.vault;
  const message = `bc: consolidate up to #${seq}`;
  try {
    const hasGitDir = await fs.stat(path.join(vault, ".git")).then((s) => s.isDirectory()).catch(() => false);
    if (!hasGitDir) {
      const init = await runGit(vault, ["init", "-q"]);
      if (!init.ok) return { ok: false, committed: false, error: init.error || init.stderr || "git init failed" };
      const name = await runGit(vault, ["config", "user.name"]);
      if (!name.ok || !name.stdout.trim()) await runGit(vault, ["config", "user.name", "BC Archivist"]);
      const email = await runGit(vault, ["config", "user.email"]);
      if (!email.ok || !email.stdout.trim()) await runGit(vault, ["config", "user.email", "bc@vault.local"]);
    }
    const gitignore = path.join(vault, ".gitignore");
    const ignoreBody = [
      "index.sqlite", "index.sqlite-*", ".locks/", "LEDGER/.lock/", ".quarantine/",
      "compress-requests.json", ARCHIVIST_ERRORS_FILE, "",
    ].join("\n");
    let hasIgnore = false;
    try {
      const cur = await fs.readFile(gitignore, "utf8").catch(() => null);
      if (cur === null) await atomicWriteFile(gitignore, ignoreBody);
      hasIgnore = true;
    } catch { /* best effort */ }
    const addPaths = ["LEDGER", STATE_FILE];
    if (hasIgnore) addPaths.push(".gitignore");
    await runGit(vault, ["add", "--", ...addPaths]);
    const commit = await runGit(vault, ["-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message]);
    if (commit.ok) {
      const head = await runGit(vault, ["rev-parse", "--short", "HEAD"]);
      return { ok: true, committed: true, commit: head.stdout.trim(), message };
    }
    const combined = `${commit.stdout}\n${commit.stderr}`;
    if (/nothing to commit|no changes added/i.test(combined)) return { ok: true, committed: false, message };
    return { ok: false, committed: false, error: (commit.stderr || commit.error || "git commit failed").trim().slice(0, 300) };
  } catch (err) {
    return { ok: false, committed: false, error: String(err?.message ?? err) };
  }
}

// ------------------------------------------------------------------------ run

async function appendArchivistError(rt, record) {
  const file = path.join(rt.vault, ARCHIVIST_ERRORS_FILE);
  await fs.appendFile(file, JSON.stringify(record) + "\n", "utf8");
}

const RUNNING = new WeakSet<any>();

/**
 * Run one consolidation pass.
 * Options: { reason, log, callModel } — callModel is injectable for tests.
 */
export async function runArchivist(rt, { reason = "manual", log = () => {}, callModel = callArchivistModel } = {}) {
  const a = rt?.opts?.archivist;
  if (!rt) return { ok: false, skipped: "no-runtime" };
  if (!a?.enabled) return { ok: false, skipped: "disabled", error: "ledger.archivist.enabled is false" };
  if (!a.baseUrl || !a.model) return { ok: false, skipped: "not-configured", error: "set ledger.archivist.baseUrl and ledger.archivist.model" };
  if (RUNNING.has(rt)) return { ok: false, skipped: "busy", error: "a consolidation pass is already running" };
  RUNNING.add(rt);
  try {
    const batch = await collectArchivistBatch(rt, rt.opts);
    if (!batch) return { ok: true, skipped: "no-new-messages", cursor: readArchivistCursor(rt) };
    const active = activeDecisions(rt);
    const messages = buildArchivistMessages(batch, active);
    let attempts = 0;
    let lastErrors = [];
    let lastRaw = null;
    let accepted = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      attempts = attempt;
      let raw;
      try {
        raw = await callModel({ opts: rt.opts, messages, batch, log });
      } catch (err) {
        lastErrors = [`model call failed: ${err?.message ?? err}`];
        lastRaw = null;
        break;
      }
      lastRaw = raw;
      let patch = null;
      let parseErr = null;
      try { patch = parseArchivistPatch(raw); } catch (err) { parseErr = err; }
      const v = patch ? validateArchivistPatch(patch, { batch, decisions: rt.decisions }) : null;
      if (v?.ok) {
        accepted = v.clean;
        break;
      }
      lastErrors = patch ? v.errors : [parseErr?.message ?? "invalid patch"];
      if (attempt < 2) {
        messages.push({ role: "assistant", content: String(raw ?? "").slice(0, 4000) });
        messages.push({ role: "user", content: `Your patch was rejected by the deterministic validator:\n- ${lastErrors.join("\n- ")}\nReturn ONLY the corrected JSON patch object.` });
      }
    }
    if (!accepted) {
      await appendArchivistError(rt, {
        at: nowIso(), reason, from_seq: batch.fromSeq, to_seq: batch.toSeq,
        errors: lastErrors, raw: lastRaw === null ? null : String(lastRaw).slice(0, 2000),
      }).catch(() => {});
      log("warn", `[archivist] rejected batch #${batch.fromSeq + 1}-#${batch.toSeq}: ${lastErrors.join("; ")}`);
      return { ok: false, error: "validation failed", errors: lastErrors, fromSeq: batch.fromSeq, toSeq: batch.toSeq, cursor: readArchivistCursor(rt) };
    }
    const applied = await applyArchivistPatch(rt, batch, accepted, reason);
    const state = await writeStateFile(rt);
    let git = { ok: false, committed: false, skipped: true };
    if (a.autoGit) git = await gitCommitVault(rt, batch.toSeq);
    log("info", `[archivist] consolidated #${batch.fromSeq + 1}-#${batch.toSeq}: ${applied.newDecisions} new decision(s), ${applied.superseded} superseded${applied.rollup ? ", rollup " + applied.rollup : ""}${git.committed ? " · git " + git.commit : ""}`);
    return {
      ok: true, fromSeq: batch.fromSeq, toSeq: batch.toSeq, cursor: batch.toSeq, attempts,
      newDecisions: applied.newDecisions, superseded: applied.superseded, rollup: applied.rollup,
      stateChars: state.chars, git,
    };
  } catch (err) {
    await appendArchivistError(rt, { at: nowIso(), reason, error: String(err?.message ?? err) }).catch(() => {});
    log("warn", `[archivist] failed: ${err?.message ?? err}`);
    return { ok: false, error: String(err?.message ?? err) };
  } finally {
    RUNNING.delete(rt);
  }
}

// ------------------------------------------------------------------ scheduler

const SCHED = new WeakMap<any, any>();

function pendingMessages(rt): number {
  return rt.store.countArchivistPending(readArchivistCursor(rt));
}

function armArchivistTimer(rt, s, log) {
  const a = rt.opts.archivist;
  if (!archivistConfigured(rt.opts)) return;
  if (s.timer || s.running) return;
  if (pendingMessages(rt) < a.triggerEvents) return;
  const wait = Math.max(1000, a.idleMs);
  s.timer = setTimeout(async () => {
    s.timer = null;
    if (s.running) return;
    if (Date.now() - s.lastActivity < a.idleMs) {
      armArchivistTimer(rt, s, log);
      return;
    }
    if (pendingMessages(rt) < a.triggerEvents) return;
    s.running = true;
    try {
      await runArchivist(rt, { reason: "auto", log });
    } catch { /* logged inside */ }
    finally {
      s.running = false;
      if (pendingMessages(rt) >= a.triggerEvents) armArchivistTimer(rt, s, log);
    }
  }, wait);
  s.timer.unref?.();
}

/**
 * Called on every proxy turn: marks activity, and when enough new messages have
 * accumulated arms a one-shot timer that fires after `idleMs` of quiet.
 */
export function noteArchivistActivity(rt, log = () => {}) {
  if (!rt || !archivistConfigured(rt.opts)) return;
  let s = SCHED.get(rt);
  if (!s) {
    s = { lastActivity: 0, timer: null, running: false };
    SCHED.set(rt, s);
  }
  s.lastActivity = Date.now();
  if (s.timer || s.running) return;
  try { armArchivistTimer(rt, s, log); } catch { /* best effort */ }
}

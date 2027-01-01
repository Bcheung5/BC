// @ts-nocheck
// BC: the Ledger / Memory Diary page, served at /__bili/ledger next to bili's
// own panel, plus its small JSON API:
//   GET  /__bili/ledger/data?session=<id>   health + diary (boxes with raw messages) + verify + auto-compact state
//   POST /__bili/ledger/auto-compact        { on: true|false }  -> compress.injectNudge in the bili config
//   POST /__bili/ledger/compress-now        { session }         -> one-shot compression nudge for that session

import { readFileSync } from "node:fs";
import { applyEdits, modify } from "jsonc-parser";
import { configFile } from "../paths.js";
import { loadOptions, parseBiliConfig } from "../config.js";
import { getLedgerRuntime } from "./hooks.js";
import { archivistConfigured, readArchivistCursor, runArchivist } from "./archivist.js";
import { atomicWriteFile } from "./util.js";

function sendJson(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

const MAX_BODY_BYTES = 65536;

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  let body = "";
  let size = 0;
  for await (const chunk of req) {
    size += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
    if (size > maxBytes) {
      const err = new Error("request body too large");
      err.code = "BODY_TOO_LARGE";
      throw err;
    }
    body += chunk;
  }
  return body;
}

/** Current Auto-compact state: compress.injectNudge in the bili config (unset = true, bili's default). JSONC-tolerant. */
export function readAutoCompact() {
  const file = configFile();
  try {
    const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const obj = parseBiliConfig(text);
    const v = obj && typeof obj === "object" && obj.compress && typeof obj.compress === "object" ? obj.compress.injectNudge : undefined;
    if (typeof v === "boolean") return { value: v, source: "file", file };
    return { value: true, source: "default", file };
  } catch (err) {
    return { value: null, source: "unreadable", file, error: String(err?.message ?? err) };
  }
}

export async function sendLedgerPage(res) {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
  res.end(LEDGER_PAGE_HTML);
}

export async function sendLedgerData(res, url) {
  const u = new URL(url, "http://localhost");
  const wanted = u.searchParams.get("session") || null;
  const rt = await getLedgerRuntime();
  const autoCompact = readAutoCompact();
  if (!rt) {
    return sendJson(res, 200, { ok: false, reason: "ledger disabled or vault unreadable (check the `ledger` block / BC_LEDGER / BC_LEDGER_VAULT)", autoCompact });
  }
  const health = await rt.health(wanted);
  const diary = await rt.diary(health.session);
  let verify = { ok: false, checked: 0, head: { seq: 0, hash: "" } };
  try {
    const v = await rt.ledger.verify();
    verify = { ok: v.ok, checked: v.checked, head: { seq: v.head.seq, hash: String(v.head.hash).slice(0, 12) } };
  } catch { /* verify failure keeps ok:false */ }
  const decisionsActive = [...rt.decisions.values()].filter((d) => d.status === "active").length;
  const arch = rt.opts.archivist ?? {};
  const archCursor = readArchivistCursor(rt);
  let archPending = 0;
  try { archPending = rt.store.countArchivistPending(archCursor); } catch { archPending = 0; }
  return sendJson(res, 200, {
    ok: true,
    vault: rt.vault,
    session: health.session,
    sessions: health.sessions,
    health: { events: health.ledger.events, counts: health.ledger.counts, messages: health.messages, rawChars: health.rawChars, boxedChars: health.boxedChars, darkMessages: health.darkMessages, recalls: health.recalls, boxes: health.boxes },
    diary,
    verify,
    autoCompact,
    decisions: { active: decisionsActive, total: rt.decisions.size },
    archivist: { enabled: !!arch.enabled, configured: archivistConfigured(rt.opts), model: arch.model || null, cursor: archCursor, pending: archPending },
  });
}

/** POST /__bili/ledger/auto-compact  { on }  — writes compress.injectNudge (JSONC-preserving) and hot-applies opts.compress. */
export async function handleAutoCompact(req, res, opts) {
  let body;
  try { body = JSON.parse((await readBody(req)) || "{}"); } catch (err) {
    if (err?.code === "BODY_TOO_LARGE") return sendJson(res, 413, { ok: false, error: "request body too large" });
    return sendJson(res, 400, { ok: false, error: "body must be JSON" });
  }
  const on = body?.on;
  if (typeof on !== "boolean") return sendJson(res, 400, { ok: false, error: 'body must be {"on": true|false}' });
  const file = configFile();
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return sendJson(res, 200, { ok: false, error: "cannot read " + file + ": " + (err?.message ?? err) });
  }
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const plain = text.replace(/^\uFEFF/, "");
  let obj;
  try {
    obj = parseBiliConfig(plain);
  } catch (err) {
    return sendJson(res, 200, { ok: false, error: "invalid config JSON: " + (err?.message ?? err) });
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return sendJson(res, 200, { ok: false, error: "config top level is not an object" });
  const comp = obj.compress;
  if (comp !== undefined && (comp === null || typeof comp !== "object" || Array.isArray(comp))) {
    return sendJson(res, 200, { ok: false, error: '"compress" in the config is not an object' });
  }
  // jsonc-parser modify+applyEdits preserve comments, trailing commas and formatting.
  const edits = modify(plain, ["compress", "injectNudge"], on, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } });
  const after = bom + applyEdits(plain, edits);
  try {
    await atomicWriteFile(file, after);
  } catch (err) {
    return sendJson(res, 200, { ok: false, error: "could not write " + file + ": " + (err?.message ?? err) });
  }
  // Hot-apply to the running proxy (the same thing bili's own config PUT does).
  try {
    if (opts) {
      const fresh = loadOptions();
      opts.compress = fresh.compress;
    }
  } catch { /* the file is written; the next start picks it up */ }
  return sendJson(res, 200, { ok: true, autoCompact: { value: on, source: "file", file } });
}

/** POST /__bili/ledger/consolidate — run one Archivist consolidation pass now. */
export async function handleConsolidate(req, res) {
  const rt = await getLedgerRuntime();
  if (!rt) return sendJson(res, 200, { ok: false, error: "ledger disabled" });
  if (!archivistConfigured(rt.opts)) {
    return sendJson(res, 200, { ok: false, error: "Archivist is not configured: set ledger.archivist.enabled, baseUrl and model in the bili config" });
  }
  const result = await runArchivist(rt, { reason: "web", log: () => {} });
  return sendJson(res, 200, result);
}

/** POST /__bili/ledger/compress-now  { session } */
export async function handleCompressNow(req, res) {
  let body;
  try { body = JSON.parse((await readBody(req)) || "{}"); } catch (err) {
    if (err?.code === "BODY_TOO_LARGE") return sendJson(res, 413, { ok: false, error: "request body too large" });
    return sendJson(res, 400, { ok: false, error: "body must be JSON" });
  }
  const session = typeof body?.session === "string" && body.session.trim() ? body.session.trim() : null;
  if (!session) return sendJson(res, 400, { ok: false, error: "session is required" });
  const rt = await getLedgerRuntime();
  if (!rt) return sendJson(res, 200, { ok: false, error: "ledger disabled" });
  const r = await rt.requestCompressNow(session);
  return sendJson(res, 200, { ok: true, ...r });
}

const LEDGER_PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BC · Ledger &amp; Memory Diary</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--panel:#fff;--ink:#1c2430;--mute:#6b7686;--line:#dfe4ea;--accent:#3b6ef6;--warn:#b45309;--bad:#c0392b;--good:#1a7f37;--chip:#eef1f6}
@media (prefers-color-scheme:dark){:root{--bg:#0f1216;--panel:#171c23;--ink:#e6e9ee;--mute:#8b96a5;--line:#2a323d;--accent:#6b93ff;--warn:#f0a04b;--bad:#ff6b6b;--good:#57c785;--chip:#202834}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.top{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;padding:10px 18px;background:var(--panel);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5}
.brand b{font-size:16px}.brand .sub{color:var(--mute);margin-left:6px}
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.btn{font:inherit;border:1px solid var(--line);background:var(--chip);color:var(--ink);border-radius:8px;padding:5px 12px;cursor:pointer;text-decoration:none}
.btn:hover{border-color:var(--accent)}.btn.on{color:var(--good)}.btn.off{color:var(--warn)}.btn.small{padding:2px 8px;font-size:12px}
select{font:inherit;border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:8px;padding:4px 8px;max-width:280px}
main{max-width:1080px;margin:0 auto;padding:16px 18px 60px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:6px 0 14px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.card .k{color:var(--mute);font-size:12px}.card .v{font-size:18px;font-weight:600;margin-top:2px}
.card .v.good{color:var(--good)}.card .v.bad{color:var(--bad)}
.legend{color:var(--mute);font-size:12px;margin:0 0 14px}
.day{display:flex;align-items:center;gap:10px;margin:20px 0 8px;color:var(--mute);font-weight:600;letter-spacing:.04em}
.day:after{content:"";flex:1;height:1px;background:var(--line)}
.tree{margin-left:6px;border-left:2px solid var(--line);padding-left:14px}
.box{background:var(--panel);border:1px solid var(--line);border-radius:10px;margin:0 0 10px;position:relative}
.box:before{content:"";position:absolute;left:-17px;top:18px;width:14px;height:2px;background:var(--line)}
.box[open]{border-color:var(--accent)}
summary.box-head{list-style:none;cursor:pointer;display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px 12px}
summary.box-head::-webkit-details-marker{display:none}
.arrow{color:var(--mute);display:inline-block;transition:transform .12s}
details[open] .arrow{transform:rotate(90deg)}
.btime{color:var(--mute);font-variant-numeric:tabular-nums}
.btitle{font-weight:600}
.chip{background:var(--chip);border-radius:999px;padding:1px 8px;font-size:12px;color:var(--mute)}
.chip.warn{color:var(--warn)}.chip.rec{color:var(--accent)}.chip.off{color:var(--bad)}
.body{border-top:1px solid var(--line);padding:10px 14px 12px}
.summary{white-space:pre-wrap;margin:2px 0 10px}
.raw{border-left:2px solid var(--line);margin-left:4px;padding-left:12px}
.msg{margin:0 0 10px}
.msg-head{display:flex;gap:8px;color:var(--mute);font-size:12px;align-items:baseline}
.msg-head .seq{color:var(--accent);font-weight:600}
.msg-text{white-space:pre-wrap;word-break:break-word;margin-top:2px}
.empty{color:var(--mute);padding:24px 4px}
.toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:var(--ink);color:var(--bg);padding:8px 16px;border-radius:10px;max-width:90vw;z-index:9}
</style></head>
<body>
<header class="top">
  <div class="brand"><b>BC</b><span class="sub">Ledger · Memory Diary</span></div>
  <div class="controls">
    <select id="session" title="Chat session"></select>
    <button id="compress-now" class="btn" title="Ask the AI to compress this chat on its next message">Compress now</button>
    <button id="auto-toggle" class="btn" title="Whether bili compresses on its own (compress.injectNudge)">Auto-compact: …</button>
    <button id="consolidate" class="btn" title="Run the background Archivist side-AI now: consolidate new messages into decisions + STATE.md">Consolidate now</button>
    <a class="btn" href="/__bili/">← bili panel</a>
  </div>
</header>
<div id="toast" class="toast" hidden></div>
<main>
  <section id="cards" class="cards"></section>
  <section id="legend" class="legend"></section>
  <section id="diary"></section>
</main>
<script>
var state = { data: null };
function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function hhmm(ms) { try { var d = new Date(ms); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); } catch (e) { return '?'; } }
function dayOf(ms) { try { return new Date(ms).toISOString().slice(0, 10); } catch (e) { return '?'; } }
function toast(msg, ms) { var t = document.getElementById('toast'); t.textContent = msg; t.hidden = false; clearTimeout(window.__tt); window.__tt = setTimeout(function () { t.hidden = true; }, ms || 4000); }
async function api(path, body) {
  var res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  try { return await res.json(); } catch (e) { return { ok: false, error: 'HTTP ' + res.status }; }
}
async function load(session) {
  var url = '/__bili/ledger/data' + (session ? '?session=' + encodeURIComponent(session) : '');
  var d = await api(url);
  if (!d.ok) { state.data = d; render(); return; }
  state.data = d;
  render();
}
function render() {
  var d = state.data || {};
  var sel = document.getElementById('session');
  var sessions = d.sessions || [];
  sel.innerHTML = '';
  var opts = sessions.slice();
  if (d.session && opts.indexOf(d.session) < 0) opts.push(d.session);
  if (!opts.length) { var o0 = document.createElement('option'); o0.textContent = '(no sessions yet)'; sel.appendChild(o0); }
  for (var i = 0; i < opts.length; i++) { var o = document.createElement('option'); o.value = opts[i]; o.textContent = opts[i]; if (opts[i] === d.session) o.selected = true; sel.appendChild(o); }
  var ac = d.autoCompact || {};
  var tg = document.getElementById('auto-toggle');
  tg.textContent = 'Auto-compact: ' + (ac.value === true ? 'ON' : ac.value === false ? 'OFF' : '?');
  tg.className = 'btn ' + (ac.value === true ? 'on' : ac.value === false ? 'off' : '');
  var cards = document.getElementById('cards');
  if (!d.ok) {
    cards.innerHTML = '';
    document.getElementById('legend').textContent = '';
    document.getElementById('diary').innerHTML = '<div class="empty">' + esc(d.reason || 'ledger not available') + '</div>';
    return;
  }
  var h = d.health || {}, v = d.verify || {};
  var a = d.autoCompact || {};
  cards.innerHTML =
    '<div class="card"><div class="k">Integrity</div><div class="v ' + (v.ok ? 'good' : 'bad') + '">' + (v.ok ? 'intact' : 'FAILED') + '</div></div>' +
    '<div class="card"><div class="k">Ledger events</div><div class="v">' + (h.events || 0) + '</div></div>' +
    '<div class="card"><div class="k">Messages (raw)</div><div class="v">' + (h.messages || 0) + '</div></div>' +
    '<div class="card"><div class="k">Boxes</div><div class="v">' + ((h.boxes || []).length) + '</div></div>' +
    '<div class="card"><div class="k">Recalls</div><div class="v">' + (h.recalls || 0) + '</div></div>' +
    '<div class="card"><div class="k">Decisions</div><div class="v">' + ((d.decisions && d.decisions.active) || 0) + '</div></div>' +
    '<div class="card"><div class="k">Auto-compact</div><div class="v ' + (a.value === false ? 'good' : '') + '">' + (a.value === true ? 'ON' : a.value === false ? 'MANUAL' : '?') + '</div></div>';
  document.getElementById('legend').textContent = 'Session ' + (d.session || '(none)') + '  ·  ' + (h.messages || 0) + ' raw messages (' + (h.rawChars || 0) + ' chars), ' + (h.darkMessages || 0) + ' not in any box  ·  vault: ' + (d.vault || '') + '  ·  ' + (d.autoCompact && d.autoCompact.source === 'file' ? 'auto-compact from config file' : (d.autoCompact && d.autoCompact.source) || '');
  var boxes = d.diary || [];
  var diary = document.getElementById('diary');
  if (!boxes.length) {
    diary.innerHTML = '<div class="empty">No boxes yet. Compression blocks appear here as soon as bili compresses a range of this chat.<br>Raw messages are already being captured into the ledger.</div>';
    return;
  }
  var html = '', day = '';
  for (var i = 0; i < boxes.length; i++) {
    var b = boxes[i];
    var dd = dayOf(b.createdAt);
    if (dd !== day) { if (day !== '') html += '</div>'; day = dd; html += '<div class="day"><span>' + esc(dd) + '</span></div><div class="tree">'; }
    html += '<details class="box"><summary class="box-head">' +
      '<span class="arrow">▸</span>' +
      '<span class="btime">' + hhmm(b.createdAt) + '</span>' +
      '<span class="btitle">' + esc(b.title || '(untitled)') + '</span>' +
      (b.from && b.to ? '<span class="chip">raw #' + esc(b.from) + '–#' + esc(b.to) + ' · ' + esc(b.raw ? b.raw.length : 0) + ' msg</span>' : '<span class="chip">no raw mapping</span>') +
      (b.dropped && b.dropped.length ? '<span class="chip warn">⚠ dropped: ' + esc(b.dropped.join(', ')) + '</span>' : '') +
      (b.recalled ? '<span class="chip rec">recalled ' + esc(b.recalled) + '×</span>' : '') +
      (b.active === false ? '<span class="chip off">inactive</span>' : '') +
      '</summary><div class="body"><div class="summary">' + esc(b.summary || '') + '</div><div class="raw">';
    var raw = b.raw || [];
    for (var j = 0; j < raw.length; j++) {
      var r = raw[j];
      if (r.missing) { html += '<div class="msg"><div class="msg-head"><span class="seq">#' + esc(r.seq) + '</span><span>(missing)</span></div></div>'; continue; }
      html += '<div class="msg"><div class="msg-head"><span class="seq">#' + esc(r.seq) + '</span><span>' + esc(r.kind) + '</span><span>' + esc(String(r.ts || '').slice(11, 19)) + 'Z</span></div><div class="msg-text">' + esc(r.text) + '</div></div>';
    }
    html += '</div></div></details>';
  }
  html += '</div>';
  diary.innerHTML = html;
}
document.getElementById('session').addEventListener('change', function (e) { load(e.target.value); });
document.getElementById('auto-toggle').addEventListener('click', async function () {
  var d = state.data || {};
  var cur = d.autoCompact ? d.autoCompact.value : null;
  if (cur === null) { toast('auto-compact state is unknown (config unreadable)'); return; }
  var r = await api('/__bili/ledger/auto-compact', { on: !cur });
  if (!r.ok) { toast(r.error || 'could not change auto-compact'); return; }
  toast('Auto-compact ' + (r.autoCompact.value ? 'ON — bili compresses on its own' : 'OFF — bili compresses only when asked'));
  load(d.session);
});
document.getElementById('compress-now').addEventListener('click', async function () {
  var d = state.data || {};
  if (!d.session) { toast('no session selected'); return; }
  var r = await api('/__bili/ledger/compress-now', { session: d.session });
  if (!r.ok) { toast(r.error || 'could not request compression'); return; }
  toast('Compress requested — the next message in this chat carries a compression nudge.');
});
document.getElementById('consolidate').addEventListener('click', async function () {
  var d = state.data || {};
  if (d.archivist && !d.archivist.configured) { toast('Archivist not configured: set ledger.archivist.enabled, baseUrl and model'); return; }
  toast('Consolidating… the side model may take a few seconds.');
  var r = await api('/__bili/ledger/consolidate', {});
  if (!r.ok) {
    var why = r.error || (r.errors && r.errors[0]) || r.skipped || 'consolidation failed';
    toast('Consolidate: ' + why, 7000);
    return;
  }
  if (r.skipped) { toast('Nothing new to consolidate (' + r.skipped + ')'); return; }
  toast('Consolidated: ' + (r.newDecisions || 0) + ' new decision(s), ' + (r.superseded || 0) + ' superseded' + (r.git && r.git.committed ? ' · git ' + r.git.commit : ''));
  load(d.session);
});
load(new URLSearchParams(location.search).get('session'));
</script>
</body></html>`;

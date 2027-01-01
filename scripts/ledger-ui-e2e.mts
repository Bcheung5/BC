import { execFile, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { LedgerRuntime, closeLedgerRuntimesUnder } from "../src/ledger/runtime.ts";
import { resolveLedgerOptions } from "../src/ledger/config.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-ui-"));
const vault = path.join(tmp, "vault");
const cfg = path.join(tmp, "bc-config.json");

// mock Archivist side-AI (OpenAI-compatible /v1/chat/completions)
const archHits: string[] = [];
const archServer = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    archHits.push(b);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({
      new_decisions: [{ topic: "trading", statement: "Max position is 2% of equity; the thin-book fill saw 3.1% slippage.", source_seqs: [1, 2] }],
      supersede: [],
      box_rollup: { title: "Thin-book ETH perp fill", summary: "Filled an ETH perp into a thin book during the 14:30 vacuum with 3.1% slippage; max position 2% of equity.", source_seqs: [1, 2] },
    }) } }] }));
  });
});
await new Promise<void>((r) => archServer.listen(0, "127.0.0.1", r));
const archPort = (archServer.address() as any).port;
await fs.writeFile(cfg, JSON.stringify({
  ledger: { vault, archivist: { enabled: true, baseUrl: `http://127.0.0.1:${archPort}/v1`, model: "mock-arch", autoGit: true, idleMs: 30000 } },
  providers: {},
}));

// seed the vault: a captured conversation + one box + a recall-driven query
const rt0 = await LedgerRuntime.open(resolveLedgerOptions({ ledger: { vault } }, {}));
const session: any = { id: "zcode-demo", state: { blocks: [] } };
const msgs = [
  { id: "r1", role: "user", contentType: "text", text: "ETH perp fill: 3.1% slippage on a thin book during the 14:30 liquidity vacuum." },
  { id: "r2", role: "assistant", contentType: "text", text: "Noted the fill at 3.1% slippage. Max position size is 2% of equity per trade." },
  { id: "r3", role: "user", contentType: "text", text: "should I size up the ETH perp entry right now?" },
];
await rt0.capture("zcode-demo", msgs);
session.state.blocks.push({ blockId: "b1", summary: "Filled 0.5 ETH perp into a thin book at 14:30; slippage 3.1%. Max position 2% of equity.", tier: 1, topic: "Thin-book ETH perp fill", active: true, createdAt: Date.now() - 3600_000, directMessageIds: ["r1", "r2"], effectiveMessageIds: ["r1", "r2"] });
await rt0.syncBoxes(session);
const carrier = { id: "acp_summary_b1", role: "user", contentType: "text", text: "[summary carrier]" };
await rt0.applyPages([carrier, msgs[2]], { sessionId: "zcode-demo" });

const received: any[] = [];
const upstream = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    received.push({ url: req.url, body: b });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }));
  });
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
const uPort = (upstream.address() as any).port;
const proxyPort = await new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => resolve(p)); }); });

let log = "";
const env = { ...process.env, XDG_DATA_HOME: path.join(tmp, "data") };
delete env.BC_LEDGER_VAULT;
delete env.BC_LEDGER;
const proc = spawn(process.execPath, [path.join(REPO, "dist", "index.js"), "start", "--port", String(proxyPort), "--config", cfg], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
proc.stdout.on("data", (d) => (log += d));
proc.stderr.on("data", (d) => (log += d));
const base = `http://127.0.0.1:${proxyPort}`;

try {
  let health: any = null;
  for (let i = 0; i < 80 && !health?.ok; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { health = await (await fetch(`${base}/__bili/health`)).json(); } catch { /* wait */ }
  }
  assert.equal(health?.ok, true, "proxy up");

  // 1) The Ledger page is served and the bili panel links to it
  const page = await fetch(`${base}/__bili/ledger`);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.ok(html.includes("Memory Diary"), "ledger page html");
  const panel = await (await fetch(`${base}/__bili/`)).text();
  assert.ok(panel.includes("/__bili/ledger"), "bili panel links to the Ledger page");

  // 2) Data API
  const data = await (await fetch(`${base}/__bili/ledger/data`)).json();
  console.log("data:", JSON.stringify({ ok: data.ok, session: data.session, sessions: data.sessions, events: data.health?.events, boxes: data.health?.boxes?.length, diary: data.diary?.length, verify: data.verify, autoCompact: data.autoCompact }));
  assert.equal(data.ok, true);
  assert.equal(data.session, "zcode-demo");
  assert.equal(data.diary.length, 1);
  assert.equal(data.diary[0].raw.length, 2);
  assert.equal(data.verify.ok, true);
  assert.equal(data.autoCompact.value, true, "unset injectNudge means auto-compact ON (bili default)");

  // 3) Auto-compact toggle writes compress.injectNudge and hot-applies
  const off = await (await fetch(`${base}/__bili/ledger/auto-compact`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on: false }) })).json();
  console.log("toggle off:", JSON.stringify(off));
  assert.equal(off.ok, true);
  assert.equal(off.autoCompact.value, false);
  const cfgAfter = JSON.parse(await fs.readFile(cfg, "utf8"));
  assert.equal(cfgAfter.compress.injectNudge, false);
  const data2 = await (await fetch(`${base}/__bili/ledger/data`)).json();
  assert.equal(data2.autoCompact.value, false);
  const on = await (await fetch(`${base}/__bili/ledger/auto-compact`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on: true }) })).json();
  assert.equal(on.ok, true);
  assert.equal(JSON.parse(await fs.readFile(cfg, "utf8")).compress.injectNudge, true);
  const bad = await (await fetch(`${base}/__bili/ledger/auto-compact`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on: "yes" }) })).json();
  assert.equal(bad.ok, false);

  // 4) Compress now sets the one-shot flag. This mock upstream is loopback, and loopback
  //    sessions have bili's ACP surface off (no compress tool) — so the flag must NOT be
  //    consumed (H6): no compress() nudge may be injected on a session that has no tool.
  const now = await (await fetch(`${base}/__bili/ledger/compress-now`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: "zcode-demo" }) })).json();
  console.log("compress-now:", JSON.stringify(now));
  assert.equal(now.ok, true);
  const pending = JSON.parse(await fs.readFile(path.join(vault, "compress-requests.json"), "utf8"));
  assert.ok(pending["zcode-demo"], "flag written");

  const ask = async (sessionId: string, messages: any[]) => {
    const res = await fetch(`${base}/bili/http://127.0.0.1:${uPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer t", "x-acp-session": sessionId },
      body: JSON.stringify({ model: "mock-model", messages, stream: false }),
    });
    return { status: res.status, text: await res.text() };
  };
  const r = await ask("zcode-demo", [carrier, msgs[2]]);
  console.log("request after compress-now:", r.status);
  assert.equal(r.status, 200, r.text.slice(0, 300));
  await new Promise((r2) => setTimeout(r2, 300));
  const pending2 = JSON.parse(await fs.readFile(path.join(vault, "compress-requests.json"), "utf8"));
  assert.ok(pending2["zcode-demo"], "flag NOT consumed on a loopback session (no compress tool there — H6)");
  const sent = JSON.parse(received[0].body).messages as any[];
  console.log("upstream messages roles:", sent.map((m: any) => m.role).join(","));
  const last = sent[sent.length - 1];
  assert.ok(!String(last.content).includes("efficiency nudge"), "no compress() nudge was injected on the loopback session");
  console.log("last upstream message (first 200):", String(last.content).slice(0, 200).replace(/\n/g, " "));

  // 5) Archivist: "Consolidate now" button + endpoint → decision + STATE.md + git commit
  assert.ok((await (await fetch(`${base}/__bili/ledger`)).text()).includes("Consolidate now"), "Consolidate now button present");
  const pre = await (await fetch(`${base}/__bili/ledger/data`)).json();
  assert.equal(pre.archivist.configured, true);
  assert.equal(pre.decisions.active, 0);
  const cons = await (await fetch(`${base}/__bili/ledger/consolidate`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  console.log("consolidate:", JSON.stringify({ ok: cons.ok, newDecisions: cons.newDecisions, superseded: cons.superseded, rollup: cons.rollup, git: cons.git }));
  assert.equal(cons.ok, true, JSON.stringify(cons));
  assert.equal(cons.newDecisions, 1);
  assert.equal(archHits.length, 1, "side model called once");
  assert.ok(cons.rollup && String(cons.rollup).startsWith("rollup-1-2"), "rollup box created for the batch");
  const stateMd = await fs.readFile(path.join(vault, "STATE.md"), "utf8");
  assert.ok(stateMd.includes("# BC project state") && stateMd.includes("## trading") && stateMd.includes("Max position is 2% of equity"));
  const gitLog = await new Promise<string>((resolve, reject) => execFile("git", ["-C", vault, "log", "--oneline", "-1"], (e, out) => (e ? reject(e) : resolve(String(out)))));
  assert.ok(gitLog.includes("bc: consolidate up to #3"), gitLog);
  const post = await (await fetch(`${base}/__bili/ledger/data`)).json();
  assert.equal(post.decisions.active, 1);
  assert.equal(post.archivist.pending, 0);
  const cons2 = await (await fetch(`${base}/__bili/ledger/consolidate`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  assert.equal(cons2.ok, true);
  assert.equal(cons2.skipped, "no-new-messages");
  console.log("UI OK");
} catch (err) {
  console.error("UI FAILED:", err);
  console.error("--- proxy log tail ---\n" + log.slice(-2500));
  process.exitCode = 1;
} finally {
  try { proc.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  try { upstream.close(); } catch {}
  try { archServer.close(); } catch {}
  closeLedgerRuntimesUnder(vault);
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}

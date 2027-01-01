import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { LedgerRuntime, closeLedgerRuntimesUnder } from "../src/ledger/runtime.ts";
import { resolveLedgerOptions } from "../src/ledger/config.ts";

const REPO = path.resolve(import.meta.dirname, "..");
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-e2e-"));
const vault = path.join(tmp, "vault");
const cfg = path.join(tmp, "bc-config.json");
await fs.writeFile(cfg, JSON.stringify({ ledger: { vault }, compress: { injectNudge: false } }));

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

const freePort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => resolve(p)); }); });
const proxyPort = await freePort();

let log = "";
const env = { ...process.env, XDG_DATA_HOME: path.join(tmp, "data") };
delete env.BC_LEDGER_VAULT;
delete env.BC_LEDGER;
const proc = spawn(process.execPath, [path.join(REPO, "dist", "index.js"), "start", "--port", String(proxyPort), "--config", cfg], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
proc.stdout.on("data", (d) => (log += d));
proc.stderr.on("data", (d) => (log += d));

const cleanup = async () => {
  try { proc.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 500));
  try { upstream.close(); } catch {}
  closeLedgerRuntimesUnder(vault);
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
};

const messagesOf = (body: string) => JSON.parse(body).messages as any[];
const userTexts = (body: string) => messagesOf(body).filter((m: any) => m.role === "user").map((m: any) => String(m.content));

try {
  let health: any = null;
  for (let i = 0; i < 80 && !health?.ok; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { health = await (await fetch(`http://127.0.0.1:${proxyPort}/__bili/health`)).json(); } catch { /* not up yet */ }
  }
  if (!health?.ok) throw new Error("proxy did not become healthy:\n" + log.slice(-2000));
  console.log("proxy healthy:", health.version);

  const ask = async (session: string, messages: any[]) => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${uPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test", "x-acp-session": session },
      body: JSON.stringify({ model: "mock-model", messages, stream: false }),
    });
    const text = await res.text();
    return { status: res.status, text };
  };

  // ── Phase A: plain conversation → captured raw, forwarded unchanged ─────────
  const m1 = { role: "user", content: "ETH perp fill: 3.1% slippage on a thin book during the 14:30 liquidity vacuum." };
  const m2 = { role: "assistant", content: "Noted the fill at 3.1% slippage." };
  const m3 = { role: "user", content: "should I size up the ETH perp entry right now?" };
  const r1 = await ask("e2e-plain", [m1, m2, m3]);
  assert.equal(r1.status, 200, r1.text);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(received.length, 1);
  assert.ok(!received[0].body.includes("archivist-pages"), "no pages when nothing is hidden");

  const rt = await LedgerRuntime.open(resolveLedgerOptions({ ledger: { vault } }, {}));
  const plain = rt.events.filter((e: any) => e.meta?.session === "e2e-plain");
  console.log("phase A events:", plain.map((e: any) => `${e.seq}:${e.kind}`).join(" "));
  assert.deepEqual(plain.map((e: any) => e.kind), ["user_message", "assistant_message", "user_message"], "3 raw messages captured");
  assert.equal(plain[0].text, m1.content, "captured raw text verbatim");

  // ── Phase B: seed a folded session (as if bili had compressed #1–#2 into box b1)
  // and send the client view with the carrier + the new question.
  const foldRaw = [m1, m2, m3].map((m, i) => ({ id: `f${i + 1}`, role: m.role, contentType: "text", text: m.content }));
  const before = rt.events.length;
  await rt.capture("e2e-folded", foldRaw);
  const foldEvents = rt.events.slice(before);
  const foldSeqs = foldEvents.map((e: any) => e.seq);
  await rt.ledger.append("box", "Filled 0.5 ETH perp into a thin book at 14:30; slippage 3.1%.", {
    meta: { session: "e2e-folded", blockId: "b1", tier: 1, topic: "Thin-book ETH perp fill", title: "Thin-book ETH perp fill", active: true, createdAt: Date.now() - 60000, rawSeqs: foldSeqs.slice(0, 2), from: foldSeqs[0], to: foldSeqs[1], msgCount: 2, dropped: [], sig: "seed-e2e" },
  });
  console.log("phase B seeded raw seqs", foldSeqs.join(","), "+ box b1 covering", foldSeqs.slice(0, 2).join(","));

  const carrier = { role: "user", content: "[summary carrier] Filled 0.5 ETH perp into a thin book at 14:30; slippage 3.1%." };
  const q2 = { role: "user", content: "should I size up the ETH perp entry right now?" };
  const r2 = await ask("e2e-folded", [carrier, q2]);
  assert.equal(r2.status, 200, r2.text);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(received.length, 2);
  const users2 = userTexts(received[1].body);
  const lastUser = users2[users2.length - 1];
  console.log("--- last user message as the upstream saw it ---\n" + lastUser.slice(0, 1000));
  assert.ok(lastUser.includes("should I size up the ETH perp entry right now?"), "original message text present");
  assert.ok(lastUser.indexOf("should I size up") < lastUser.indexOf('<archivist-pages'), "pages appended after the original message");
  assert.ok(lastUser.includes('<archivist-pages source="ledger">'), "pages block injected by the real lane");
  assert.ok(lastUser.includes("3.1% slippage on a thin book"), "raw text of the box attached (forced uncompression)");
  assert.ok(lastUser.includes("[box b1"), "box page present");

  // ── Phase C: isolation — an unrelated fresh session gets no pages ──────────
  const r3 = await ask("e2e-other", [{ role: "user", content: "Write a haiku about the sea." }]);
  assert.equal(r3.status, 200, r3.text);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(received.length, 3);
  assert.ok(!received[2].body.includes("archivist-pages"), "no pages for an unrelated session");

  // ── Ledger state after all this ─────────────────────────────────────────────
  const rt2 = await LedgerRuntime.open(resolveLedgerOptions({ ledger: { vault } }, {}));
  const recall = rt2.events.filter((e: any) => e.kind === "recall" && e.meta?.session === "e2e-folded");
  console.log("phase C: recall audit events:", recall.length, JSON.stringify(recall[0]?.meta?.pages));
  assert.equal(recall.length, 1, "one recall audit event for the folded session");
  const v = await rt2.ledger.verify();
  assert.equal(v.ok, true, JSON.stringify(v.problems));
  console.log("ledger verify:", v.ok, "checked", v.checked);
  console.log("E2E OK");
} catch (err) {
  console.error("E2E FAILED:", err);
  console.error("--- proxy log tail ---\n" + log.slice(-4000));
  process.exitCode = 1;
} finally {
  await cleanup();
}

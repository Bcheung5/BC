// BC ledger-tripwire demo: a scripted walkthrough in a throwaway vault.
//
//   node --import tsx scripts/ledger-demo.mts
//
// Shows the whole memory loop without any network or model:
//   capture -> compression block recorded as a box -> tripwire fires ->
//   the RAW text of the box is attached to the new message -> health -> verify.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LedgerRuntime, closeLedgerRuntimesUnder } from "../src/ledger/runtime.ts";
import { resolveLedgerOptions } from "../src/ledger/config.ts";

const line = (s = "") => console.log(s);
const rule = (t: string) => line(`\n== ${t} ${"=".repeat(Math.max(0, 70 - t.length))}`);

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bc-ledger-demo-"));
try {
  const rt = await LedgerRuntime.open(resolveLedgerOptions({ ledger: { vault: tmp } }, {}));
  const session: any = { id: "demo-chat", state: { blocks: [] } };
  const U = (id: string, text: string) => ({ id, role: "user", contentType: "text", text });
  const A = (id: string, text: string) => ({ id, role: "assistant", contentType: "text", text });

  rule("1. Messages pass through the proxy and are captured RAW into the ledger");
  const m1 = U("r1", "ETH perp fill: 3.1% slippage on a thin book during the 14:30 liquidity vacuum.");
  const m2 = A("r2", "Noted the fill at 3.1% slippage. Max position size is 2% of equity per trade.");
  const m3 = U("r3", "should I size up the ETH perp entry right now?");
  const added = await rt.capture("demo-chat", [m1, m2, m3]);
  line(`  captured ${added.added} messages (no "remember this" step)`);
  for (const e of rt.events) line(`  #${e.seq} ${e.kind}  ${JSON.stringify(e.text.slice(0, 70))}`);

  rule("2. bili compresses #1-#2 into a summary block -> a dated BOX pointing at the raw events");
  session.state.blocks.push({ blockId: "b1", summary: "Filled 0.5 ETH perp into a thin book at 14:30; slippage 3.1%. Max position 2% of equity.", tier: 1, topic: "Thin-book ETH perp fill", active: true, createdAt: Date.now() - 3_600_000, directMessageIds: ["r1", "r2"], effectiveMessageIds: ["r1", "r2"] });
  await rt.syncBoxes(session);
  const box = rt.events.find((e: any) => e.kind === "box")!;
  line(`  box #${box.meta.blockId}  "${box.meta.title}"  raw #${box.meta.from}-#${box.meta.to}  (${box.meta.msgCount} messages)`);
  line(`  summary: ${box.text}`);
  line(`  [!] figures in raw but not in the summary: ${box.meta.dropped.join(", ") || "(none)"}`);

  rule("3. Next request: history shows the summary carrier instead of #1-#2 -> the tripwire fires");
  const carrier = { id: "acp_summary_b1", role: "user", contentType: "text", text: "[summary carrier] " + box.text };
  const q = U("r4", "the book looks thin right now, should I size up the ETH perp entry?");
  const out = await rt.applyPages([carrier, q], { sessionId: "demo-chat" });
  line("  outbound user message the model receives:");
  line("  " + String(out[out.length - 1].text).split("\n").join("\n  "));

  rule("4. Memory health");
  const h = await rt.health("demo-chat");
  line(`  messages ${h.messages} raw (${h.rawChars} chars)  |  in boxes: ${h.boxes.reduce((s: number, b: any) => s + b.msgCount, 0)}  |  recalls ${h.recalls}`);
  for (const b of h.boxes) line(`  box #${b.blockId}  ${b.msgCount} msgs  recalled ${b.recalled}x  dropped: ${b.dropped.join(", ") || "none"}`);

  rule("5. Tamper-evident ledger");
  const v = await rt.ledger.verify();
  line(`  verify: ${v.ok ? "ok" : "FAILED"}  |  ${v.checked} events  |  head #${v.head.seq} ${String(v.head.hash).slice(0, 10)}...`);

  rule("Done");
  line(`  vault was a throwaway (${tmp}); your real one is ~/.bc/vault`);
  line(`  dashboard: run "bc start" then open http://127.0.0.1:8787/__bili/ledger`);
  line(`  cli:       bc ledger status | health | diary --raw | recall "..." | verify`);
} finally {
  closeLedgerRuntimesUnder(tmp);
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
}

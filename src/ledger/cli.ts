// @ts-nocheck
// `bc ledger …` commands: inspect the ledger-tripwire memory from the terminal.

import { getLedgerRuntime } from "./hooks.js";

const USAGE = `bc ledger — inspect the ledger-tripwire memory

  bc ledger status [session]        events, boxes, integrity, vault path
  bc ledger verify                  walk the hash chain (tamper check)
  bc ledger health [session]        per-box: time range, raw messages, dropped figures, recalls
  bc ledger diary [session] [--raw] the Memory Diary: boxes in time order (--raw expands their messages)
  bc ledger search <query>          keyword search over the raw ledger (SQLite FTS5)
  bc ledger get <seq|id>            print one raw event
  bc ledger recover                 re-attach the head pointer to a valid note chain (after a partial restore)
  bc ledger reindex                 drop the derived index.sqlite and rebuild it from LEDGER/
  bc ledger sleep                   run one Archivist consolidation pass now (side-AI; needs ledger.archivist config)
  bc ledger recall <query>          simulate the tripwire for a question (scores + gate; never writes)
  bc ledger concept list | add <name> [aliases...] | remove <name>
`;

const line = (s = "") => process.stdout.write(s + "\n");
const short = (t, n = 100) => {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};
const when = (iso) => String(iso ?? "").replace("T", " ").slice(0, 16) + "Z";

function fmtBox(b) {
  const parts = [
    `#${b.blockId}`,
    when(b.created),
    b.title ? `"${b.title}"` : "(untitled)",
    b.from && b.to ? `raw #${b.from}–#${b.to} (${b.msgCount ?? "?"} msg)` : "no raw mapping",
    `raw ${b.rawChars ?? "?"} chars`,
    b.dropped?.length ? `dropped: ${b.dropped.join(", ")}` : null,
    b.recalled ? `recalled ${b.recalled}×` : "not recalled yet",
    b.active === false ? "inactive" : null,
  ].filter(Boolean);
  return parts.join("  ·  ");
}

export async function runLedgerCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    line(USAGE);
    return sub ? 0 : 2;
  }
  const rt = await getLedgerRuntime();
  if (!rt) {
    console.error("[ledger] the ledger is disabled or its vault could not be opened (check the `ledger` block in the bili config, or BC_LEDGER / BC_LEDGER_VAULT)");
    return 1;
  }
  try {
    if (sub === "status") {
      const h = await rt.health(rest[0] ?? null);
      const v = await rt.ledger.verify();
      line(`BC ledger — vault ${rt.vault}`);
      line(`  events ${h.ledger.events}  ·  ${Object.entries(h.ledger.counts).map(([k, n]) => `${k} ${n}`).join("  ")}`);
      line(`  session ${h.session ?? "(none)"}  ·  messages ${h.messages} (raw ${h.rawChars} chars)  ·  boxes ${h.boxes.length}  ·  recalls ${h.recalls}`);
      line(`  index sqlite ${rt.store.countEvents()} event(s)  ·  ${rt.store.countBoxes()} box(es)  ·  ${rt.store.countAugment()} cached page(s)  ·  recall scope ${rt.opts.recall.scope}  ·  embedder ${rt.embedMode}`);
      line(`  integrity ${v.ok ? "ok" : "FAILED"}  ·  checked ${v.checked}  ·  head #${v.head.seq} ${String(v.head.hash).slice(0, 10)}…`);
      if (!v.ok) for (const p of v.problems) line(`  [!] ${p.type}: ${p.file} — ${p.detail}`);
      return v.ok ? 0 : 1;
    }
    if (sub === "verify") {
      const v = await rt.ledger.verify();
      if (v.ok) {
        line(`[ok] ledger intact: ${v.checked} events, head #${v.head.seq} ${String(v.head.hash).slice(0, 10)}…`);
        return 0;
      }
      line(`[FAIL] ledger verification failed (${v.problems.filter((p) => !p.info).length} problem(s))`);
      for (const p of v.problems) line(`  ${p.info ? "info" : "!!"} ${p.type}: ${p.file} — ${p.detail}`);
      return 1;
    }
    if (sub === "health") {
      const h = await rt.health(rest[0] ?? null);
      line(`Chat memory health — session ${h.session ?? "(none)"}`);
      line(`  ledger    ${h.ledger.events} events  ·  ${Object.entries(h.ledger.counts).map(([k, n]) => `${k} ${n}`).join("  ")}`);
      line(`  messages  ${h.messages} raw (${h.rawChars} chars)  ·  in boxes: ${h.boxes.reduce((s, b) => s + b.msgCount, 0)}  ·  not in any box: ${h.darkMessages}`);
      line(`  boxes     ${h.boxes.length}  ·  recalls ${h.recalls}`);
      for (const b of h.boxes) line(`    ${fmtBox(b)}`);
      return 0;
    }
    if (sub === "diary") {
      const raw = rest.includes("--raw");
      const sid = rest.find((a) => !a.startsWith("--")) ?? null;
      const boxes = await rt.diary(sid);
      if (!boxes.length) {
        line("(no boxes yet — compression blocks appear here once bili compresses a range)");
        return 0;
      }
      let day = "";
      for (const b of boxes) {
        const d = new Date(b.createdAt ?? 0).toISOString().slice(0, 10);
        if (d !== day) {
          day = d;
          line(`\n${d}`);
        }
        line(`  ┣━ box #${b.blockId}  ${when(new Date(b.createdAt).toISOString())}  "${b.title}"${b.recalled ? `  (recalled ${b.recalled}×)` : ""}`);
        line(`  ┃  ${short(b.summary, 160)}`);
        if (b.dropped?.length) line(`  ┃  ⚠ raw-only figures: ${b.dropped.join(", ")}`);
        for (const r of b.raw) {
          if (r.missing) {
            line(`  ┃  └─ #${r.seq} (missing)`);
            continue;
          }
          if (raw) {
            line(`  ┃  ├─ #${r.seq} ${when(r.ts)} ${r.kind}`);
            for (const t of String(r.text).split("\n")) line(`  ┃  │    ${short(t, 200)}`);
          } else {
            line(`  ┃  ├─ #${r.seq} ${r.kind}: ${short(r.text, 90)}`);
          }
        }
      }
      return 0;
    }
    if (sub === "search") {
      const q = rest.join(" ").trim();
      if (!q) {
        console.error("bc ledger search: <query> is required");
        return 2;
      }
      const found = await rt.search(q, { k: 10 });
      if (!found.length) {
        line("(nothing found)");
        return 0;
      }
      for (const f of found) line(`#${f.event.seq}  ${f.event.kind}  ${when(f.event.ts)}  score ${f.score}  ${short(f.event.text, 110)}`);
      return 0;
    }
    if (sub === "get") {
      const key = rest[0];
      if (!key) {
        console.error("bc ledger get: <seq|id> is required");
        return 2;
      }
      const ev = await rt.ledger.readEvent(/^\d+$/.test(key) ? Number(key) : key);
      if (!ev) {
        console.error(`bc ledger get: no event ${key}`);
        return 1;
      }
      line(`#${ev.seq}  ${ev.kind}  ${ev.ts}  id ${ev.id}`);
      line(JSON.stringify(ev.meta ?? {}));
      line("---");
      line(ev.text);
      return 0;
    }
    if (sub === "recall") {
      const q = rest.join(" ").trim();
      if (!q) {
        console.error("bc ledger recall: <query> is required");
        return 2;
      }
      const h = await rt.health();
      const sid = h.session ?? "default";
      const needles = rt.opts.recall.toolExcerptChars > 0 ? (await import("./runtime.js")).needleTokens(q) : [];
      if (needles.length) line(`exact needles for tool evidence: ${needles.join(", ")}`);
      const scored = await rt.scoreDocs(q, sid);
      if (!scored.length) line("(below the tripwire floor — nothing would fire)");
      for (const c of scored) {
        const aliases = rt._aliasHits(c.doc, q);
        const gate = await rt.verifier.verify({ query: q, event: { text: c.doc.text } });
        line(`candidate box #${c.doc.blockId}  score ${c.score}  fts ${c.parts.fts} vector ${c.parts.vector} terms ${c.parts.terms} phrase ${c.parts.phrase}${c.parts.superseded ? "  superseded ×0.25" : ""}${aliases.length ? "  alias +0.15 (" + aliases.join(", ") + ")" : ""}  gate ${gate.ok ? "PASS" : "reject"} (${gate.reason})`);
      }
      if (scored.length) {
        const built = await rt._buildBlock(q, sid, new Map(), { learn: false }); // simulation: never touches learned.json
        line("");
        line(built.block || "(no pages within budget)");
      }
      return 0;
    }
    if (sub === "recover") {
      const actions = await rt.ledger.recover();
      if (!actions.length) line("[ok] nothing to recover — the head pointer already matches the notes");
      else for (const a of actions) line(`[recover] ${a.action}${a.seq ? ` #${a.seq}` : ""}${a.id ? ` ${a.id}` : ""}${a.file ? ` (${a.file})` : ""}`);
      const v = await rt.ledger.verify();
      line(`verify: ${v.ok ? "ok" : "FAILED"} (${v.checked} events, head #${v.head.seq})`);
      return v.ok ? 0 : 1;
    }
    if (sub === "reindex") {
      const r = await rt.reindex();
      line(`[ok] index.sqlite rebuilt from LEDGER/: ${r.events} event(s), ${r.boxes} box(es), ${r.decisions} decision(s)`);
      return 0;
    }
    if (sub === "sleep" || sub === "consolidate") {
      const { runArchivist } = await import("./archivist.js");
      const res = await runArchivist(rt, { reason: "cli", log: (_lvl, msg) => console.error(msg) });
      if (res.ok) {
        if (res.skipped) {
          line(`[ok] nothing to consolidate (${res.skipped}; cursor #${res.cursor ?? 0})`);
        } else {
          const git = res.git?.committed ? ` · git ${res.git.commit}` : res.git?.error ? ` · git failed: ${res.git.error}` : "";
          line(`[ok] consolidated #${res.fromSeq + 1}–#${res.toSeq}: ${res.newDecisions} new decision(s), ${res.superseded} superseded${res.rollup ? `, rollup ${res.rollup}` : ""} · STATE.md ${res.stateChars} chars${git}`);
        }
        return 0;
      }
      console.error(`[archivist] ${res.error ?? res.skipped ?? "failed"}${res.errors?.length ? ":\n  " + res.errors.join("\n  ") : ""}`);
      return 1;
    }
    if (sub === "concept") {
      const action = rest[0];
      if (!action || action === "list") {
        const list = rt.concepts.list();
        if (!list.length) line("(no concepts — add one: bc ledger concept add \"liquidity vacuum\" \"thin book\" \"no depth\")");
        for (const c of list) line(`${c.name}  ←  ${c.aliases.join(", ") || "(no aliases)"}`);
        return 0;
      }
      if (action === "add") {
        const [name, ...aliases] = rest.slice(1);
        if (!name) {
          console.error("bc ledger concept add: <name> [aliases...]");
          return 2;
        }
        const c = await rt.concepts.add(name, aliases);
        line(`[ok] concept "${c.name}" aliases: ${c.aliases.join(", ") || "(none)"}`);
        return 0;
      }
      if (action === "remove") {
        const name = rest[1];
        if (!name) {
          console.error("bc ledger concept remove: <name>");
          return 2;
        }
        const ok = await rt.concepts.remove(name);
        line(ok ? `[ok] removed concept "${name}"` : `(no concept "${name}")`);
        return ok ? 0 : 1;
      }
      console.error(USAGE);
      return 2;
    }
    console.error(`bc ledger: unknown action "${sub}"\n`);
    console.error(USAGE);
    return 2;
  } catch (err) {
    console.error(`bc ledger: ${err?.message ?? err}`);
    return 1;
  }
}

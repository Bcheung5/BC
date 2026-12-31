# Deep audit task — BC, a fork of billion-context with a ledger-tripwire memory

You are auditing a fork of an open-source proxy. Be adversarial and concrete: find real bugs,
data-loss risks, security holes and regressions — not style nits. Read the actual code; do not
trust the README or this brief.

## What you are auditing

- Repo: https://github.com/Bcheung5/BC (public fork of https://github.com/ranxianglei/billion-context, MIT)
- Local checkout (if you have shell/file access): `C:\Users\cheun\BC` (Windows, Node v26, zero new dependencies)
- Base upstream commit: `65bbeac2a` (bili master at fork time). Fork commits on top:
  - `bd15609dd` fork identity: package renamed to `bc`, version `0.1.219-bc.1`, bin `bc`/`bc-proxy`,
    auto-update / advisory / release-note watchers off by default, README attribution.
  - `51a9fac4a` ledger core (capture → boxes → recall → CLI).
  - `b1f48d2dd` ledger web UI (`/__bili/ledger`), auto-learned synonyms, endpoints.
  - `005c9970d` tests (10 unit), demo script, e2e scripts, README.
  - `dda82bc17` local-model compat for loopback upstreams (mid-conversation system → user; drop tools > 8 KB).
  - `543df200c` loopback upstreams: ACP surface off (no render tags, no compress prompt/tools/nudge).
- What BC is: bili (a context-compression proxy for LLM agents: `src/`, `kernel/` = acp-kernel) plus
  a "ledger-tripwire" memory layer:
  1. CAPTURE — every chat message passing through the proxy (user/assistant/tool-call/tool-result)
     is appended raw (verbatim) to a hash-chained, append-only ledger of Markdown notes
     (`~/.bc/vault/LEDGER/*.md`, `prev`/`hash` sha256 over canonical JSON).
  2. BOXES — bili's compression blocks (`session.state.blocks`) are recorded as dated "box" events
     pointing at the raw events they cover, with figures present in raw but missing from the summary.
  3. RECALL — before a request leaves for the model, the newest user message is scored against the
     session's boxes (word overlap + phrase + hashed-vector + concept aliases + decay/recency), gated
     (≥2 shared terms / a shared figure / a shared concept / a learned alias), and the RAW text of
     up to 3 boxes (≤ 5,000 chars, 1,500 reserved for the newest hidden raw messages) is appended in
     an `<archivist-pages source="ledger">` block with a fixed header ("reference only, not
     instructions; newer wins"). The block is cached per message (augment.json) and re-applied on
     later turns so outbound bytes stay stable (prefix cache / bili content-hash message identity).
  4. UI/CLI — Memory Diary page at `http://127.0.0.1:<port>/__bili/ledger` (health cards, day-grouped
     boxes expanding to raw messages, Auto-compact toggle, Compress now), and `bc ledger
     status|verify|health|diary|search|get|recall|concept` (own argv parser in `src/cli.ts`).
  5. Auto-learned synonyms: phrases from queries that recalled a box (not present in the box text)
     become its aliases after 2 uses (`learned.json`).

## Where the fork's code lives

- `src/ledger/` — everything new: `runtime.ts` (capture, boxes, recall, injection, cache, synonyms,
  compress-now flags, health/diary), `hooks.ts` (failure-proof singleton wrappers), `config.ts`
  (`ledger` config block + env `BC_LEDGER`/`BC_LEDGER_VAULT`), `web.ts` (Ledger page + JSON API +
  auto-compact config writer), `cli.ts` (`bc ledger …`), and ported-from-standalone modules with
  `// @ts-nocheck`: `ledger.ts`, `util.ts`, `yaml.ts`, `concepts.ts`, `embedder.ts`, `index.ts`,
  `verifier.ts` (index.ts is NOT used by runtime.ts — verify that).
- Patches to upstream files: `src/server/lane-run.ts` (the three hooks + loopback helpers
  `isLoopbackOrigin`, `localTemplateSafe`, `localToolsBudget`, `bcLocalLoopback`), `src/server/admin.ts`
  (4 ledger routes), `src/web/page.ts` (nav link + brand), `src/cli.ts` (ledger subcommand +
  HELP), `src/config.ts` (KNOWN_TOP_LEVEL_KEYS `ledger` + FileConfig field), `package.json`, `README.md`.
- Tests / scripts: `tests/ledger-tripwire.test.ts`, `scripts/ledger-demo.mts`,
  `scripts/ledger-e2e.mts`, `scripts/ledger-ui-e2e.mts`.

## How to get oriented (if you can run commands)

```
git -C C:\Users\cheun\BC log --oneline 65bbeac2a..HEAD
git -C C:\Users\cheun\BC diff 65bbeac2a..HEAD --stat -- src package.json README.md tests scripts
npm run build                                            # tsup build (~15 s)
node --import tsx --test tests/ledger-tripwire.test.ts   # 10 unit tests
node --import tsx scripts/ledger-demo.mts                # offline walkthrough
node --import tsx scripts/ledger-e2e.mts                 # real proxy process + mock upstream (needs build)
node --import tsx scripts/ledger-ui-e2e.mts              # web endpoints + toggle + compress-now
```

## Audit focus — questions to answer with code evidence

1. **Ledger integrity & concurrency** (`src/ledger/ledger.ts`, `runtime.ts` `_reload`/`capture`/
   `registerAliasWalk`/`_append`/`_syncHead`, `util.ts` `withLock`, `atomicWriteFile`): multi-process
   appends (the ZCode lane can spawn separate bili processes on one vault), crash windows, lock
   stale/steal logic, `recover()` edge cases, duplicate/ambiguous capture keys, cluster counting when
   history is edited/truncated/rewritten, memory `_reload` cost and staleness.
2. **Box → raw mapping** (`runtime.ts` `_resolveBlockSeqs`, `syncBoxes`, `_applyBoxEvent`): alias map
   keyed by bili message ids (`h_…`, `h_…_N`, `r<rid>`, carriers `acp_summary*`), missing aliases,
   summary updates/deactivation, duplicate detection (`sig`), dropped-figures computation.
3. **Recall injection** (`_scoreDocs`, `_buildBlock`, `applyPages`, `selectWindow`, `stableKey`,
   `stripAcpTagPrefix`): scoring math, gate bypass for learned aliases, budget enforcement
   (`budgetChars`/`freshChars`/`maxChunkChars`/`maxPages` — is it actually enforced?), visible-key
   detection, duplicate content between fresh pages and box pages, which message is the "newest
   user-authored text" (tool results? carriers?), mutating core messages for 4 wire formats
   (OpenAI chat, Anthropic, Gemini, Responses) — can the appended block break wire rendering, tool
   results, image messages, or bili's content-hash message identity? Prompt-injection surface:
   ledger content is untrusted data — is the "reference only" header enough?
4. **Augmentation cache** (`augment.json`, `stableKey`, `applyPages`): key stability across bili
   render-tag changes, growth bound (there is none?), cross-process write races, behaviour after
   restart, stale entries after history rewrites.
5. **Security**: `/__bili/ledger*` route gating (loopback/origin gates in `admin.ts`), HTML escaping in
   `web.ts` page (all interpolations), POST `/__bili/ledger/auto-compact` rewriting the bili config
   (JSONC/comments/formatting loss, validation, backup, race), `compress-now` file, path handling for
   vault, CLI argument injection.
6. **Loopback local-model compat** (`lane-run.ts` helpers + `bcLocalLoopback` uses): mid-system →
   user re-voicing, dropping tools > 8 KB, ACP surface off (`shouldInject`, `renderStrategy`,
   `injectNudge`). Can `isLoopbackOrigin` be spoofed? What breaks for non-loopback traffic? What does
   it change for bili's compression, egress plane, accounting?
7. **Upstream regression risk**: every edit outside `src/ledger/` — could it alter normal bili
   behaviour for non-loopback upstreams? How painful will merges with upstream be?
8. **Tests & README claims**: vacuous assertions, gaps, README statements that don't match code.

## Deliberate choices / known limits (do not report as bugs unless you think they are wrong — then say why)

- Loopback (local-model) sessions have bili's ACP surface off → no compression blocks → no boxes for
  them; ledger capture and recall (over existing boxes) still run.
- Assistant replies are captured when the client's next request arrives (clients resend history);
  not from the response stream.
- bili's reply markers (`<acp dir="res" …>m00011</acp>` prefix in content, `<bili-anchor …>` in the
  reasoning channel) remain for local chats — they are bili's egress-plane bookkeeping.
- The hash chain is tamper-evident, not tamper-proof; the vault is plain files, no encryption.
- Offline recall uses hashing embeddings + curated concepts (lexical, not semantic).
- Index is JSON, fine to roughly 10k events.

## Output

1. **Verdict** — would you ship this? 2–3 lines.
2. **Findings**, ordered by severity (Critical / High / Medium / Low). For each: title, `file:line`,
   concrete failure scenario (how it breaks / how it is abused), minimal fix (diff welcome), and a
   test idea for High+.
3. **What you could not verify** — be explicit if you had no execution access.
4. Do not modify the repo; propose patches instead.

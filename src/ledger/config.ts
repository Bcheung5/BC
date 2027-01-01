// BC ledger configuration: the `ledger` block of the bili config file plus env
// overrides (BC_LEDGER=0 disables it, BC_LEDGER_VAULT sets the vault path).

import os from "node:os";
import path from "node:path";
import { loadConfigFile } from "../config.js";

export interface LedgerRecallOptions {
  /** Max box pages attached to one message. */
  maxPages: number;
  /** Max characters of page text attached to one message (wrapper/header excluded). */
  budgetChars: number;
  /** Of that budget, the part reserved for the newest hidden raw messages. */
  freshChars: number;
  /** Max characters of raw text taken from one box. */
  maxChunkChars: number;
  /** Queries shorter than this are never augmented. */
  minQueryChars: number;
  /** Tripwire score floor. */
  floor: number;
  /** Run the heuristic gate (the Bouncer) on each candidate box. */
  gate: boolean;
  /**
   * Which boxes may be recalled: "vault" (default — every session in this
   * vault, so a forced new chat window still recalls prior work) or "session"
   * (only boxes recorded for the current chat).
   */
  scope: "vault" | "session";
  /** Characters of a tool_result excerpt pulled on an exact figure/path/error hit (0 = off). */
  toolExcerptChars: number;
  /**
   * Cold/post-compaction turns: when the outbound view has at most this many
   * user/assistant messages, pin the active decisions as a <project-state>
   * block next to <archivist-pages> (0 disables).
   */
  coldTurnMessages: number;
  /** Character cap for the <project-state> block. */
  stateChars: number;
}

export interface LedgerEmbedderOptions {
  /** "hashing" (offline, deterministic default), "ollama" (/api/embed) or "openai" (/v1/embeddings, e.g. LM Studio). Falls back to hashing when unreachable. */
  type: "hashing" | "ollama" | "openai";
  model: string;
  baseUrl: string;
  timeoutMs: number;
}

/** Phase 3 background Archivist: a side model that consolidates new raw messages into decisions. */
export interface LedgerArchivistOptions {
  enabled: boolean;
  /** OpenAI-compatible base URL, e.g. http://127.0.0.1:1234/v1 (LM Studio) or a cloud endpoint. */
  baseUrl: string;
  model: string;
  /** Optional env var name holding a bearer key (empty = no Authorization header). */
  apiKeyEnv: string;
  /** Auto-trigger after this many new user/assistant messages since the cursor. */
  triggerEvents: number;
  /** Auto-trigger only after the proxy has been idle this long. */
  idleMs: number;
  maxBatchMessages: number;
  maxBatchChars: number;
  timeoutMs: number;
  maxTokens: number;
  /** Commit LEDGER + STATE.md to a git repo inside the vault after each validated pass. */
  autoGit: boolean;
}

export interface LedgerOptions {
  enabled: boolean;
  vault: string;
  recall: LedgerRecallOptions;
  embedder: LedgerEmbedderOptions;
  archivist: LedgerArchivistOptions;
}

export const DEFAULT_RECALL: LedgerRecallOptions = {
  maxPages: 3,
  budgetChars: 5000,
  freshChars: 1500,
  maxChunkChars: 2000,
  minQueryChars: 12,
  floor: 0.15,
  gate: true,
  scope: "vault",
  toolExcerptChars: 800,
  coldTurnMessages: 4,
  stateChars: 1500,
};

export const DEFAULT_EMBEDDER: LedgerEmbedderOptions = {
  type: "hashing",
  model: "nomic-embed-text",
  baseUrl: "http://127.0.0.1:11434",
  timeoutMs: 8000,
};

export const DEFAULT_ARCHIVIST: LedgerArchivistOptions = {
  enabled: false,
  baseUrl: "",
  model: "",
  apiKeyEnv: "",
  triggerEvents: 25,
  idleMs: 30000,
  maxBatchMessages: 30,
  maxBatchChars: 20000,
  timeoutMs: 120000,
  maxTokens: 2048,
  autoGit: true,
};

export function defaultVault(): string {
  return path.join(os.homedir(), ".bc", "vault");
}

function expandHome(p: string): string {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

const num = (v: unknown, fallback: number): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

/** Merge the `ledger` config block over the defaults, then apply env overrides. */
export function resolveLedgerOptions(fileConfig: unknown, env: NodeJS.ProcessEnv = process.env): LedgerOptions {
  const root = fileConfig && typeof fileConfig === "object" ? (fileConfig as Record<string, unknown>) : {};
  const raw = root.ledger && typeof root.ledger === "object" && !Array.isArray(root.ledger) ? (root.ledger as Record<string, unknown>) : {};
  const rc = raw.recall && typeof raw.recall === "object" && !Array.isArray(raw.recall) ? (raw.recall as Record<string, unknown>) : {};
  const recall: LedgerRecallOptions = {
    maxPages: Math.max(0, Math.floor(num(rc.maxPages, DEFAULT_RECALL.maxPages))),
    budgetChars: Math.max(500, Math.floor(num(rc.budgetChars, DEFAULT_RECALL.budgetChars))),
    freshChars: Math.max(0, Math.floor(num(rc.freshChars, DEFAULT_RECALL.freshChars))),
    maxChunkChars: Math.max(200, Math.floor(num(rc.maxChunkChars, DEFAULT_RECALL.maxChunkChars))),
    minQueryChars: Math.max(1, Math.floor(num(rc.minQueryChars, DEFAULT_RECALL.minQueryChars))),
    floor: num(rc.floor, DEFAULT_RECALL.floor),
    gate: rc.gate !== false,
    scope: rc.scope === "session" ? "session" : "vault",
    toolExcerptChars: Math.max(0, Math.floor(num(rc.toolExcerptChars, DEFAULT_RECALL.toolExcerptChars))),
    coldTurnMessages: Math.max(0, Math.floor(num(rc.coldTurnMessages, DEFAULT_RECALL.coldTurnMessages))),
    stateChars: Math.max(0, Math.floor(num(rc.stateChars, DEFAULT_RECALL.stateChars))),
  };
  const emb = raw.embedder && typeof raw.embedder === "object" && !Array.isArray(raw.embedder) ? (raw.embedder as Record<string, unknown>) : {};
  const embType: LedgerEmbedderOptions["type"] = emb.type === "ollama" ? "ollama" : emb.type === "openai" ? "openai" : "hashing";
  const embedder: LedgerEmbedderOptions = {
    type: embType,
    model: typeof emb.model === "string" && emb.model.trim()
      ? emb.model.trim()
      : embType === "openai" ? "text-embedding-nomic-embed-text-v1.5" : DEFAULT_EMBEDDER.model,
    baseUrl: typeof emb.baseUrl === "string" && emb.baseUrl.trim()
      ? emb.baseUrl.trim()
      : embType === "openai" ? "http://127.0.0.1:1234/v1" : DEFAULT_EMBEDDER.baseUrl,
    timeoutMs: Math.max(100, Math.floor(num(emb.timeoutMs, DEFAULT_EMBEDDER.timeoutMs))),
  };
  const arch = raw.archivist && typeof raw.archivist === "object" && !Array.isArray(raw.archivist) ? (raw.archivist as Record<string, unknown>) : {};
  const archivist: LedgerArchivistOptions = {
    enabled: arch.enabled === true,
    baseUrl: typeof arch.baseUrl === "string" ? arch.baseUrl.trim().replace(/\/+$/, "") : "",
    model: typeof arch.model === "string" ? arch.model.trim() : "",
    apiKeyEnv: typeof arch.apiKeyEnv === "string" ? arch.apiKeyEnv.trim() : "",
    triggerEvents: Math.max(1, Math.floor(num(arch.triggerEvents, DEFAULT_ARCHIVIST.triggerEvents))),
    idleMs: Math.max(1000, Math.floor(num(arch.idleMs, DEFAULT_ARCHIVIST.idleMs))),
    maxBatchMessages: Math.max(1, Math.floor(num(arch.maxBatchMessages, DEFAULT_ARCHIVIST.maxBatchMessages))),
    maxBatchChars: Math.max(500, Math.floor(num(arch.maxBatchChars, DEFAULT_ARCHIVIST.maxBatchChars))),
    timeoutMs: Math.max(1000, Math.floor(num(arch.timeoutMs, DEFAULT_ARCHIVIST.timeoutMs))),
    maxTokens: Math.max(128, Math.floor(num(arch.maxTokens, DEFAULT_ARCHIVIST.maxTokens))),
    autoGit: arch.autoGit !== false,
  };
  let vault = typeof raw.vault === "string" && raw.vault.trim() ? raw.vault.trim() : defaultVault();
  vault = expandHome(vault);
  if (env.BC_LEDGER_VAULT) vault = expandHome(env.BC_LEDGER_VAULT);
  let enabled = raw.enabled !== false;
  if (env.BC_LEDGER !== undefined) enabled = env.BC_LEDGER !== "0" && env.BC_LEDGER !== "false";
  return { enabled, vault: path.resolve(vault), recall, embedder, archivist };
}

/** Options from the active config file and the process environment. */
export function ledgerOptions(env: NodeJS.ProcessEnv = process.env): LedgerOptions {
  let fileConfig: unknown = {};
  try {
    fileConfig = loadConfigFile();
  } catch {
    fileConfig = {};
  }
  return resolveLedgerOptions(fileConfig, env);
}

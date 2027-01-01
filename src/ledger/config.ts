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
}

export interface LedgerEmbedderOptions {
  /** "hashing" (offline, deterministic default) or "ollama" (dense embeddings, falls back to hashing when unreachable). */
  type: "hashing" | "ollama";
  model: string;
  baseUrl: string;
  timeoutMs: number;
}

export interface LedgerOptions {
  enabled: boolean;
  vault: string;
  recall: LedgerRecallOptions;
  embedder: LedgerEmbedderOptions;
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
};

export const DEFAULT_EMBEDDER: LedgerEmbedderOptions = {
  type: "hashing",
  model: "nomic-embed-text",
  baseUrl: "http://127.0.0.1:11434",
  timeoutMs: 8000,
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
  };
  const emb = raw.embedder && typeof raw.embedder === "object" && !Array.isArray(raw.embedder) ? (raw.embedder as Record<string, unknown>) : {};
  const embedder: LedgerEmbedderOptions = {
    type: emb.type === "ollama" ? "ollama" : "hashing",
    model: typeof emb.model === "string" && emb.model.trim() ? emb.model.trim() : DEFAULT_EMBEDDER.model,
    baseUrl: typeof emb.baseUrl === "string" && emb.baseUrl.trim() ? emb.baseUrl.trim() : DEFAULT_EMBEDDER.baseUrl,
    timeoutMs: Math.max(100, Math.floor(num(emb.timeoutMs, DEFAULT_EMBEDDER.timeoutMs))),
  };
  let vault = typeof raw.vault === "string" && raw.vault.trim() ? raw.vault.trim() : defaultVault();
  vault = expandHome(vault);
  if (env.BC_LEDGER_VAULT) vault = expandHome(env.BC_LEDGER_VAULT);
  let enabled = raw.enabled !== false;
  if (env.BC_LEDGER !== undefined) enabled = env.BC_LEDGER !== "0" && env.BC_LEDGER !== "false";
  return { enabled, vault: path.resolve(vault), recall, embedder };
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

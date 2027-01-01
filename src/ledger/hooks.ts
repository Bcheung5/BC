// @ts-nocheck
// Thin, failure-proof wrappers the bili request pipeline calls. Any ledger
// error is logged and swallowed: the proxy must keep forwarding even if the
// ledger vault is unreadable.

import { loadConfigFile } from "../config.js";
import { resolveLedgerOptions } from "./config.js";
import { LedgerRuntime } from "./runtime.js";
import { noteArchivistActivity } from "./archivist.js";

let runtimePromise = null;
let lastFailureAt = 0;

function options() {
  let fileConfig = {};
  try {
    fileConfig = loadConfigFile();
  } catch {
    fileConfig = {};
  }
  return resolveLedgerOptions(fileConfig, process.env);
}

/** The process-wide ledger runtime (lazy; null when disabled or the vault cannot be opened). */
export function getLedgerRuntime() {
  if (!runtimePromise) {
    const o = options();
    if (!o.enabled) {
      runtimePromise = Promise.resolve(null);
      return runtimePromise;
    }
    if (Date.now() - lastFailureAt < 30_000) return Promise.resolve(null);
    runtimePromise = LedgerRuntime.open(o).catch((err) => {
      lastFailureAt = Date.now();
      runtimePromise = null;
      try {
        process.stderr.write(`[ledger] could not open the vault (${o.vault}): ${err?.message ?? err}\n`);
      } catch { /* ignore */ }
      return null;
    });
  }
  return runtimePromise;
}

/** For tests: forget the singleton so the next call re-reads config and reopens. */
export function resetLedgerRuntimeForTest() {
  runtimePromise = null;
  lastFailureAt = 0;
}

export async function ledgerCapture(sessionId, msgs, log = () => {}) {
  try {
    const rt = await getLedgerRuntime();
    if (rt) {
      await rt.capture(sessionId, msgs, log);
      noteArchivistActivity(rt, log);
    }
  } catch (err) {
    log("warn", `[ledger] capture failed: ${err?.message ?? err}`);
  }
}

export async function ledgerRegisterAlias(sessionId, msgs, log = () => {}) {
  try {
    const rt = await getLedgerRuntime();
    if (rt) rt.registerAliasWalk(sessionId, msgs);
  } catch (err) {
    log("warn", `[ledger] alias registration failed: ${err?.message ?? err}`);
  }
}

export async function ledgerSyncBoxes(session, log = () => {}) {
  try {
    const rt = await getLedgerRuntime();
    if (rt) {
      await rt.syncBoxes(session, log);
      noteArchivistActivity(rt, log);
    }
  } catch (err) {
    log("warn", `[ledger] box sync failed: ${err?.message ?? err}`);
  }
}

/** Returns the outbound core messages with ledger pages attached (or the input untouched). */
export async function ledgerApplyPages(core, { sessionId, enabled = true, log = () => {} } = {}) {
  try {
    const rt = await getLedgerRuntime();
    if (!rt || !enabled) return core;
    const out = await rt.applyPages(core, { sessionId, enabled, log });
    noteArchivistActivity(rt, log);
    return out;
  } catch (err) {
    log("warn", `[ledger] recall failed: ${err?.message ?? err}`);
    return core;
  }
}

/** Dashboard "Compress now": mark the session so its next request carries a compression nudge. */
export async function ledgerRequestCompressNow(sessionId) {
  try {
    const rt = await getLedgerRuntime();
    if (rt) return await rt.requestCompressNow(sessionId);
  } catch { /* ignore */ }
  return null;
}

/** True once if "Compress now" was pressed for this session. */
export async function ledgerConsumeCompressNow(sessionId) {
  try {
    const rt = await getLedgerRuntime();
    if (rt) return await rt.consumeCompressNow(sessionId);
  } catch { /* ignore */ }
  return false;
}

// @ts-nocheck — ported from the standalone ledger-tripwire core (zero-dependency, tested).
// Concept registry: an explicit, explainable synonym layer for the offline
// embedder. A concept ("liquidity vacuum") with aliases ("thin book", "low
// liquidity") makes notes that use different words for the same thing share a
// strong vector feature, which is what lets a tripwire fire on meaning rather
// than exact wording. Managed with `lt concept add|list|remove`.

import { atomicWriteJson, canonicalJson, readJsonFile, sha256hex } from './util.js';

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phraseToRe(phrase) {
  const body = phrase.trim().split(/\s+/).map(escapeRe).join('\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'iu');
}

const normalize = (s) => String(s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

export const CONCEPT_WEIGHT = 4;

export class ConceptRegistry {
  constructor(file, data) {
    this.file = file;
    this.data = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    this._regexes = null;
  }

  static async load(file) {
    return new ConceptRegistry(file, (await readJsonFile(file)) ?? {});
  }

  get names() {
    return Object.keys(this.data).sort();
  }

  list() {
    return this.names.map((name) => ({ name, aliases: [...(this.data[name]?.aliases ?? [])] }));
  }

  _matchers() {
    if (this._regexes) return this._regexes;
    const list = [];
    for (const name of this.names) {
      const phrases = [name, ...(this.data[name]?.aliases ?? [])].filter((p) => typeof p === 'string' && p.trim());
      for (const phrase of phrases) list.push({ name, phrase: normalize(phrase), re: phraseToRe(phrase) });
    }
    this._regexes = list;
    return list;
  }

  /** Concepts whose name or any alias occurs in `text` as a whole phrase. */
  match(text) {
    const s = String(text ?? '').normalize('NFKC');
    const found = new Map();
    for (const m of this._matchers()) {
      if (found.has(m.name)) continue;
      if (m.re.test(s)) found.set(m.name, m.phrase);
    }
    return [...found].map(([name, matched]) => ({ name, matched }));
  }

  /**
   * Extra vector features for a text: one strong feature per matched concept.
   * Concepts are curated by hand, so a shared concept is treated as a stronger
   * signal than any single shared word.
   */
  features(text) {
    return this.match(text).map(({ name }) => ({ key: `concept:${name}`, weight: CONCEPT_WEIGHT }));
  }

  async add(name, aliases = []) {
    const key = normalize(name);
    if (!key) throw new Error('Concept name cannot be empty.');
    const previous = this.data[key]?.aliases ?? [];
    const merged = [...new Set([...previous, ...aliases.map(normalize).filter(Boolean), key].filter((a) => a !== key))];
    this.data[key] = { aliases: merged };
    this._regexes = null;
    await this.save();
    return { name: key, aliases: merged };
  }

  async remove(name) {
    const key = normalize(name);
    if (!this.data[key]) return false;
    delete this.data[key];
    this._regexes = null;
    await this.save();
    return true;
  }

  async save() {
    await atomicWriteJson(this.file, this.data);
  }

  /** Changes whenever the registry changes, so the index knows when to re-embed. */
  version() {
    return sha256hex(canonicalJson(this.data)).slice(0, 12);
  }
}

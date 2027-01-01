// @ts-nocheck — ported from the standalone ledger-tripwire core (zero-dependency, tested).
// Embedders turn text into sparse vectors (Map<dimension, weight>, L2-normalized).
//
// The default is fully offline and deterministic: hashed word, bigram and
// character n-gram features plus concept features. It matches wording well and
// matches meaning wherever a concept links the words. For real semantic
// matching, plug in Ollama (nomic-embed-text) once it is installed; the index
// re-embeds itself automatically when the embedder signature changes.

import { STOPWORDS, charNgrams, fnv1a, tokenize } from './util.js';

function normalize(vec) {
  let norm = 0;
  for (const v of vec.values()) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  for (const [k, v] of vec) {
    if (v === 0) vec.delete(k);
    else vec.set(k, v / norm);
  }
  return vec;
}

export class HashingEmbedder {
  constructor({ dimensions = 4096, charGrams = 4, stopwordWeight = 0, charWeight = 0.3 } = {}) {
    this.dimensions = dimensions;
    this.charGrams = charGrams;
    this.stopwordWeight = stopwordWeight;
    this.charWeight = charWeight;
    this._signature = `hashing-v2:d${dimensions}:c${charGrams}:s${stopwordWeight}:w${charWeight}`;
  }

  get signature() {
    return this._signature;
  }

  embed(text, extra = []) {
    const feats = new Map();
    const add = (key, w) => feats.set(key, (feats.get(key) || 0) + w);
    const toks = tokenize(text);
    // Content words carry the signal. Stop-words ("should I the…") are left out by default so they cannot dilute it.
    const weights = toks.map((t) => (STOPWORDS.has(t) ? this.stopwordWeight : 1));
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      const w = weights[i];
      if (w <= 0) continue;
      add(`w:${t}`, w);
      const grams = charNgrams(t, this.charGrams);
      const each = grams.length ? (this.charWeight * w) / grams.length : 0;
      for (const g of grams) add(`c:${g}`, each);
    }
    // Word pairs of adjacent content words ("eth perp"), skipping over stop-words in between.
    const content = toks.filter((_, i) => weights[i] > 0);
    for (let i = 0; i + 1 < content.length; i++) add(`b:${content[i]} ${content[i + 1]}`, 1);

    const out = new Map();
    for (const [key, w] of feats) {
      if (w <= 0) continue;
      const h = fnv1a(key);
      const idx = h % this.dimensions;
      const sign = h & 0x80000000 ? -1 : 1;
      out.set(idx, (out.get(idx) || 0) + sign * (1 + Math.log(w)));
    }
    // Extra features (concepts) are curated, so they carry their weight as given.
    for (const f of extra) {
      if (!f || !f.key) continue;
      const h = fnv1a(`f:${f.key}`);
      const idx = h % this.dimensions;
      const sign = h & 0x80000000 ? -1 : 1;
      out.set(idx, (out.get(idx) || 0) + sign * (f.weight ?? 1));
    }
    return normalize(out);
  }
}

export class OllamaEmbedder {
  constructor({ baseUrl = 'http://127.0.0.1:11434', model = 'nomic-embed-text', timeoutMs = 30000 } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.model = model;
    this.timeoutMs = timeoutMs;
  }

  get signature() {
    return `ollama-v1:${this.model}`;
  }

  async embed(text, extra = []) {
    const res = await fetch(`${this.baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: String(text).slice(0, 8000) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Ollama embed failed: HTTP ${res.status}`);
    const data = await res.json();
    const vec = data?.embeddings?.[0];
    if (!Array.isArray(vec)) throw new Error('Ollama embed: response has no embeddings');
    const out = new Map();
    vec.forEach((v, i) => out.set(i, v));
    const size = vec.length;
    for (const f of extra) {
      if (f && f.key) out.set(size + (fnv1a(`f:${f.key}`) % 1024), f.weight ?? 1);
    }
    return normalize(out);
  }
}

/** OpenAI-compatible embeddings endpoint (/v1/embeddings) — e.g. LM Studio, vLLM, or a cloud API. */
export class OpenAIEmbedder {
  constructor({ baseUrl = 'http://127.0.0.1:1234/v1', model = 'text-embedding-nomic-embed-text-v1.5', timeoutMs = 30000 } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.model = model;
    this.timeoutMs = timeoutMs;
  }

  get signature() {
    return `openai-v1:${this.model}`;
  }

  async embed(text, extra = []) {
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: String(text).slice(0, 8000) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`OpenAI embed failed: HTTP ${res.status}`);
    const data = await res.json();
    const vec = data?.data?.[0]?.embedding ?? data?.embeddings?.[0];
    if (!Array.isArray(vec)) throw new Error('OpenAI embed: response has no embedding');
    const out = new Map();
    vec.forEach((v, i) => out.set(i, v));
    const size = vec.length;
    for (const f of extra) {
      if (f && f.key) out.set(size + (fnv1a(`f:${f.key}`) % 1024), f.weight ?? 1);
    }
    return normalize(out);
  }
}

export function buildEmbedder(config) {
  const e = config.embedder ?? {};
  if (e.type === 'ollama') return new OllamaEmbedder({ ...(config.ollama ?? {}), model: e.model ?? config.ollama?.embedModel });
  if (e.type === 'openai') return new OpenAIEmbedder({ baseUrl: e.baseUrl, model: e.model, timeoutMs: e.timeoutMs });
  return new HashingEmbedder({ dimensions: e.dimensions, charGrams: e.charGrams, stopwordWeight: e.stopwordWeight, charWeight: e.charWeight });
}

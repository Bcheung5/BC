// @ts-nocheck — ported from the standalone ledger-tripwire core (zero-dependency, tested).
// Verifiers are the "Bouncer": a cheap second look at each candidate the
// tripwires set off, so that a coincidental keyword overlap never reaches the
// model. The default works offline; the Ollama verifier asks a small local
// model a strict yes/no question once Ollama is installed.

import { contentTokens, isNumberToken, tokenize } from './util.js';

export class AlwaysVerifier {
  async verify() {
    return { ok: true, reason: 'gate-off' };
  }
}

export class HeuristicVerifier {
  constructor({ concepts, minSharedTerms = 2 } = {}) {
    this.concepts = concepts;
    this.minSharedTerms = minSharedTerms;
  }

  // A page passes when it shares a concept, an exact figure, or enough terms with the query.
  async verify({ query, event }) {
    const queryTerms = [...new Set(contentTokens(query))];
    const queryNumbers = new Set(queryTerms.filter(isNumberToken));
    const docTokens = new Set(tokenize(event.text));
    const sharedTerms = queryTerms.filter((t) => docTokens.has(t));
    const sharedNumbers = sharedTerms.filter((t) => queryNumbers.has(t));
    const queryConcepts = new Set(this.concepts.match(query).map((c) => c.name));
    const sharedConcepts = this.concepts.match(event.text).map((c) => c.name).filter((c) => queryConcepts.has(c));
    const ok = sharedConcepts.length > 0 || sharedNumbers.length > 0 || sharedTerms.length >= this.minSharedTerms;
    let reason;
    if (sharedConcepts.length) reason = `shared concept: ${sharedConcepts.join(', ')}`;
    else if (sharedNumbers.length) reason = `shared figure: ${sharedNumbers.join(', ')}`;
    else if (sharedTerms.length >= this.minSharedTerms) reason = `shared terms: ${sharedTerms.join(', ')}`;
    else reason = `only ${sharedTerms.length} shared term(s)${sharedTerms.length ? ` (${sharedTerms.join(', ')})` : ''}`;
    return { ok, reason, evidence: { sharedTerms, sharedNumbers, sharedConcepts } };
  }
}

const SYSTEM_PROMPT =
  'You are a strict relevance gate for a research desk memory system. ' +
  'Decide whether the archived record would materially help answer the current message. ' +
  'Merely being about a similar topic is not enough. Answer with exactly one word: YES or NO.';

export class OllamaVerifier {
  constructor({ baseUrl = 'http://127.0.0.1:11434', model = 'llama3.2:3b', timeoutMs = 20000, onError = 'reject' } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.onError = onError;
  }

  async verify({ query, event }) {
    let content;
    try {
      const res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          stream: false,
          options: { temperature: 0 },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: `CURRENT MESSAGE:\n${String(query).slice(0, 4000)}\n\nARCHIVED RECORD:\n${String(event.text).slice(0, 4000)}\n\nWould this exact record materially help answer the current message?`,
            },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      content = (await res.json())?.message?.content ?? '';
    } catch (err) {
      if (this.onError === 'accept') return { ok: true, reason: `verifier unavailable, accepted on onError=accept (${err.message})` };
      return { ok: false, reason: `verifier unavailable, rejected (${err.message})` };
    }
    const answer = String(content).trim().toUpperCase();
    const yes = answer.startsWith('YES') || /\bYES\b/.test(answer);
    return { ok: yes, reason: yes ? 'model: YES' : `model: ${answer.slice(0, 20) || 'no answer'}` };
  }
}

export function buildVerifier(config, concepts) {
  const v = config.verifier ?? {};
  if (v.type === 'always') return new AlwaysVerifier();
  if (v.type === 'ollama') return new OllamaVerifier({ ...(config.ollama ?? {}), model: v.model ?? config.ollama?.verifyModel, onError: v.onError ?? 'reject' });
  return new HeuristicVerifier({ concepts, minSharedTerms: v.minSharedTerms });
}

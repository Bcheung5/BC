// @ts-nocheck — ported from the standalone ledger-tripwire core (zero-dependency, tested).
// A small YAML-subset reader for frontmatter written by ledger-tripwire that
// may later be re-serialized by Obsidian's property editor. It handles block
// mappings, block sequences, flow JSON, plain/quoted scalars and literal or
// folded block scalars. It is a reader only: ledger-tripwire writes its own
// exact frontmatter shape (see ledger.mjs).

export function splitFrontmatter(raw) {
  const text = String(raw).replace(/\r\n?/g, '\n');
  if (!text.startsWith('---\n')) return { frontmatter: '', body: text, hasFrontmatter: false };
  const end = text.indexOf('\n---\n', 3);
  if (end < 0) return { frontmatter: '', body: text, hasFrontmatter: false };
  return { frontmatter: text.slice(4, end), body: text.slice(end + 5), hasFrontmatter: true };
}

export function parseYamlSubset(text) {
  const lines = [];
  for (const raw of String(text).split('\n')) {
    const expanded = raw.replace(/\t/g, '    ');
    const trimmed = expanded.trimStart();
    lines.push({ indent: expanded.length - trimmed.length, text: expanded.trimEnd(), blank: trimmed === '' });
  }
  const st = { lines, i: 0 };
  skipBlanks(st);
  if (st.i >= lines.length) return {};
  const value = parseNode(st, lines[st.i].indent);
  return value === undefined ? {} : value;
}

function skipBlanks(st) {
  while (st.i < st.lines.length) {
    const line = st.lines[st.i];
    if (line.blank || line.text.trimStart().startsWith('#')) st.i++;
    else break;
  }
}

function parseNode(st, indent) {
  const content = st.lines[st.i].text.trimStart();
  if (content === '-' || content.startsWith('- ')) return parseSequence(st, indent);
  return parseMapping(st, indent);
}

const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:]+?)\s*:(?:[ \t]+(.*))?$/;

function parseMapping(st, indent) {
  const out = {};
  while (st.i < st.lines.length) {
    skipBlanks(st);
    if (st.i >= st.lines.length) break;
    const line = st.lines[st.i];
    if (line.indent < indent) break;
    const content = line.text.trimStart();
    if (line.indent > indent) { st.i++; continue; } // unexpected deeper line: skip it
    if (content === '-' || content.startsWith('- ')) break;
    const m = KEY_RE.exec(content);
    if (!m) { st.i++; continue; }
    const key = String(parseScalar(m[1]));
    const inline = m[2];
    st.i++;
    let value;
    if (inline !== undefined && inline !== '') {
      const block = /^([|>])([+-]?)$/.exec(inline);
      value = block ? parseBlockScalar(st, indent, block[1], block[2]) : parseScalar(inline);
    } else {
      const save = st.i;
      skipBlanks(st);
      if (st.i < st.lines.length && st.lines[st.i].indent > indent) value = parseNode(st, st.lines[st.i].indent);
      else st.i = save;
      if (value === undefined) value = null;
    }
    out[key] = value;
  }
  return out;
}

function parseSequence(st, indent) {
  const out = [];
  while (st.i < st.lines.length) {
    skipBlanks(st);
    if (st.i >= st.lines.length) break;
    const line = st.lines[st.i];
    const content = line.text.trimStart();
    if (line.indent !== indent || !(content === '-' || content.startsWith('- '))) break;
    if (content === '-') {
      st.i++;
      skipBlanks(st);
      if (st.i < st.lines.length && st.lines[st.i].indent > indent) out.push(parseNode(st, st.lines[st.i].indent));
      else out.push(null);
      continue;
    }
    const rest = content.slice(2);
    const nested = rest === '-' || rest.startsWith('- ');
    if (nested || (KEY_RE.test(rest) && !/^[-|>]/.test(rest))) {
      // The item's value starts on the dash line: re-read it as a deeper node.
      st.lines[st.i] = { indent: indent + 2, text: ' '.repeat(indent + 2) + rest, blank: false };
      out.push(nested ? parseSequence(st, indent + 2) : parseMapping(st, indent + 2));
    } else {
      st.i++;
      out.push(parseScalar(rest));
    }
  }
  return out;
}

function parseBlockScalar(st, indent, style, chomp) {
  const collected = [];
  while (st.i < st.lines.length) {
    const line = st.lines[st.i];
    if (!line.blank && line.indent <= indent) break;
    collected.push(line);
    st.i++;
  }
  const nonBlank = collected.filter((l) => !l.blank);
  const minIndent = nonBlank.length ? Math.min(...nonBlank.map((l) => l.indent)) : indent + 2;
  const content = collected.map((l) => (l.blank ? '' : l.text.slice(minIndent)));
  let body;
  if (style === '|') {
    body = content.join('\n');
  } else {
    const paras = [];
    let cur = [];
    for (const l of content) {
      if (l === '') { paras.push(cur); cur = []; } else cur.push(l);
    }
    paras.push(cur);
    body = paras.map((p) => p.join(' ')).join('\n');
  }
  if (chomp === '-') body = body.replace(/\n+$/, '');
  else if (chomp !== '+') body = body.replace(/\n+$/, '\n');
  return body;
}

export function parseScalar(s) {
  const str = String(s ?? '').trim();
  if (str === '') return '';
  if (str[0] === '{' || str[0] === '[') {
    try { return JSON.parse(str); } catch { /* fall through to lenient flow */ }
    try {
      return JSON.parse(str.replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":'));
    } catch {
      return str;
    }
  }
  if (str[0] === '"') {
    try { return JSON.parse(str); } catch { /* manual unescape below */ }
    return str
      .replace(/^"|"$/g, '')
      .replace(/\\(["\\/])/g, '$1')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\r/g, '\r')
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
  if (str[0] === "'") return str.replace(/^'|'$/g, '').replace(/''/g, "'");
  if (/^(true|false)$/.test(str)) return str === 'true';
  if (/^(null|~)$/.test(str)) return null;
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(str)) return Number(str);
  return str;
}

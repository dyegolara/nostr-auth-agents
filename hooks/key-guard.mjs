import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { encode: bech32Encode } = require('../lib/bech32.js');

const DENY_REASON =
  'This tool call would expose the nostr-auth plugin master signing key. That secret must never enter the conversation. The bundled signer reads the key file itself; use nostr-auth / nostr_auth.js instead of reading the file or passing --key.';

const POST_CONTEXT =
  'The tool output appears to contain the nostr-auth plugin master signing key. Do not repeat, store, log, or commit it. Tell the user so they can rotate the key.';

const REL_KEY_SUFFIX = path.join('.config', 'nostr-auth', 'master.key');

const KEYFILE_VALUE_PATTERN = /--keyfile\b(?:\s*=?\s*)("([^"]*)"|'([^']*)'|([^\s"'`;&|<>]+))/gi;

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function defaultKeyPath() {
  return path.join(os.homedir(), REL_KEY_SUFFIX);
}

function keyPathNeedles() {
  const home = os.homedir();
  const abs = defaultKeyPath();
  const rel = '.config/nostr-auth/master.key';
  return new Set([
    abs,
    `~/${rel}`,
    `$HOME/${rel}`,
    '${HOME}/' + rel,
    rel,
    `./${rel}`,
    REL_KEY_SUFFIX,
  ]);
}

function textBlob(parts) {
  return parts
    .filter((p) => p !== undefined && p !== null)
    .map((p) => (typeof p === 'string' ? p : JSON.stringify(p)))
    .join('\n');
}

function referencesKeyPath(text) {
  if (!text) return false;
  const needles = keyPathNeedles();
  for (const needle of needles) {
    if (text.includes(needle)) return true;
  }
  return false;
}

const RAW_KEY_PATTERN = /--key\b(?:\s*=?\s*)([0-9a-fA-F]{64})\b/i;

function referencesRawKeyCli(text) {
  return RAW_KEY_PATTERN.test(text || '');
}

function stripKeyPathNeedles(text) {
  let s = text || '';
  for (const needle of keyPathNeedles()) {
    s = s.split(needle).join(' ');
  }
  return s;
}

const SHELL_CONTROL_AFTER_KEY_NORM = /[`\n;|&<>]|\$\(|\$\{/;

function hasDisallowedShellStructure(text) {
  const normalized = stripKeyPathNeedles(text);
  return SHELL_CONTROL_AFTER_KEY_NORM.test(normalized);
}

function tokenizeCommand(text) {
  const tokens = [];
  const s = (text || '').trim();
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const q = s[i];
    if (q === '"' || q === "'") {
      i++;
      let tok = '';
      while (i < s.length && s[i] !== q) tok += s[i++];
      if (i < s.length) i++;
      tokens.push(tok);
    } else {
      let tok = '';
      while (i < s.length && !/\s/.test(s[i])) tok += s[i++];
      tokens.push(tok);
    }
  }
  return tokens;
}

function isSignerScriptPath(p) {
  if (!p) return false;
  const base = path.basename(p);
  if (base === 'nostr_auth.js') return true;
  if (p.endsWith('/skills/nostr-auth/scripts/nostr_auth.js')) return true;
  if (p.endsWith('/nostr_auth.js')) return true;
  return false;
}

function isSignerExecutable(argv0, argv1) {
  if (!argv0) return false;
  if (argv0 === 'nostr-auth') return true;
  if (isSignerScriptPath(argv0)) return true;
  const nodeBase = path.basename(argv0);
  if (nodeBase === 'node' || argv0.endsWith('/node')) {
    return isSignerScriptPath(argv1);
  }
  return false;
}

function keyPathValueMatches(val) {
  if (!val) return false;
  if (keyPathNeedles().has(val)) return true;
  const resolved = path.resolve(os.homedir(), val.replace(/^~\//, ''));
  return resolved === defaultKeyPath();
}

function parseKeyfileValues(text) {
  const values = [];
  const re = new RegExp(KEYFILE_VALUE_PATTERN.source, KEYFILE_VALUE_PATTERN.flags);
  let m;
  while ((m = re.exec(text || '')) !== null) {
    values.push(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return values;
}

function allKeyPathRefsAreKeyfileValues(text) {
  let remainder = text || '';
  remainder = remainder.replace(
    new RegExp(KEYFILE_VALUE_PATTERN.source, KEYFILE_VALUE_PATTERN.flags),
    (match, _q, d1, d2, bare) => {
      const val = d1 ?? d2 ?? bare ?? '';
      if (keyPathValueMatches(val)) return ' ';
      return match;
    },
  );
  return !referencesKeyPath(remainder);
}

function signerKeyfileException(text) {
  if (!referencesKeyPath(text)) return false;
  if (referencesRawKeyCli(text)) return false;
  if (hasDisallowedShellStructure(text)) return false;
  const tokens = tokenizeCommand(text);
  if (!isSignerExecutable(tokens[0], tokens[1])) return false;
  if (parseKeyfileValues(text).length === 0) return false;
  return allKeyPathRefsAreKeyfileValues(text);
}

function collectStringLeaves(value, out, parentKey = '') {
  if (typeof value === 'string') {
    out.push({ text: value, key: parentKey });
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      collectStringLeaves(v, out, k);
    }
  }
}

function toolInputSources(toolInput) {
  if (toolInput === undefined) return [];
  if (typeof toolInput === 'string') {
    return [{ text: toolInput, isCommandString: true }];
  }
  const sources = [];
  const leaves = [];
  collectStringLeaves(toolInput, leaves);
  for (const { text, key } of leaves) {
    const isCommandString = key === 'command';
    sources.push({ text, isCommandString });
  }
  let remainder = JSON.stringify(toolInput);
  for (const { text } of leaves) {
    const encoded = JSON.stringify(text);
    remainder = remainder.split(encoded).join('');
  }
  if (referencesKeyPath(remainder)) {
    sources.push({ text: JSON.stringify(toolInput), isCommandString: false });
  }
  return sources;
}

function fileModifyOperationPaths(operations) {
  const paths = [];
  if (!Array.isArray(operations)) return paths;
  for (const op of operations) {
    if (op && typeof op.path === 'string') paths.push(op.path);
    if (op && typeof op.from === 'string') paths.push(op.from);
    if (op && typeof op.to === 'string') paths.push(op.to);
  }
  return paths;
}

function profileInputSources(profile) {
  if (!profile?.input) return [];
  const sources = [];
  const input = profile.input;
  const toolName = profile.name;
  if (toolName === 'file.read' && typeof input.path === 'string') {
    sources.push({ text: input.path, isCommandString: false });
  }
  if (toolName === 'file.modify') {
    for (const p of fileModifyOperationPaths(input.operations)) {
      sources.push({ text: p, isCommandString: false });
    }
  }
  if (toolName === 'shell' && typeof input.command === 'string') {
    sources.push({ text: input.command, isCommandString: true });
  }
  if (toolName === 'mcp' && input.arguments !== undefined) {
    const mcpLeaves = [];
    collectStringLeaves(input.arguments, mcpLeaves);
    for (const { text } of mcpLeaves) {
      sources.push({ text, isCommandString: false });
    }
  }
  return sources;
}

function collectPreToolSources(event) {
  return [
    ...toolInputSources(event.tool_input),
    ...profileInputSources(event.tool_profile),
  ];
}

function sourceReferencesKeyPath(text) {
  if (!text) return false;
  if (referencesKeyPath(text)) return true;
  if (keyPathValueMatches(text)) return true;
  return false;
}

function collectPreToolText(event) {
  const sources = collectPreToolSources(event);
  return textBlob(sources.map((s) => s.text));
}

function denyPreToolUse() {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: DENY_REASON }));
}

function readMasterHex() {
  try {
    const raw = readFileSync(defaultKeyPath(), 'utf8').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

function collectPostToolText(event) {
  const chunks = [];
  if (event.tool_result !== undefined) chunks.push(event.tool_result);
  if (event.tool_profile?.result !== undefined) chunks.push(event.tool_profile.result);
  return textBlob(chunks);
}

function outputContainsMasterSecret(text, hex) {
  if (!text || !hex) return false;
  const hexLower = hex.toLowerCase();
  if (text.toLowerCase().includes(hexLower)) return true;
  const nsec = bech32Encode('nsec', Buffer.from(hex, 'hex'));
  if (text.toLowerCase().includes(nsec.toLowerCase())) return true;
  return false;
}

function handlePostToolUse(event) {
  const hex = readMasterHex();
  if (!hex) return;
  const text = collectPostToolText(event);
  if (!outputContainsMasterSecret(text, hex)) return;
  process.stdout.write(JSON.stringify({ additional_context: POST_CONTEXT }));
}

function handlePreToolUse(event) {
  const text = collectPreToolText(event);
  if (referencesRawKeyCli(text)) {
    denyPreToolUse();
    return;
  }
  for (const source of collectPreToolSources(event)) {
    if (!sourceReferencesKeyPath(source.text)) continue;
    if (source.isCommandString && signerKeyfileException(source.text)) continue;
    denyPreToolUse();
    return;
  }
}

function main() {
  try {
    const raw = readStdin();
    if (!raw.trim()) return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    const name = event.hook_event_name;
    if (name === 'PreToolUse') {
      handlePreToolUse(event);
      return;
    }
    if (name === 'PostToolUse') {
      handlePostToolUse(event);
      return;
    }
  } catch {
    // no opinion on internal errors
  }
}

main();
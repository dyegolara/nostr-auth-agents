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
  if (path.basename(argv0) === 'nostr-auth') return true;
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
  try {
    if (path.resolve(os.homedir(), val.replace(/^~\//, '')) === defaultKeyPath()) return true;
  } catch {
    // ignore
  }
  return false;
}

function allKeyPathRefsAreKeyfileValues(text) {
  const keyfilePattern = /--keyfile\b(?:\s*=?\s*)("([^"]*)"|'([^']*)'|([^\s"'`;&|<>]+))/gi;
  let remainder = text || '';
  remainder = remainder.replace(keyfilePattern, (match, _q, d1, d2, bare) => {
    const val = d1 ?? d2 ?? bare ?? '';
    if (keyPathValueMatches(val)) return ' ';
    return match;
  });
  return !referencesKeyPath(remainder);
}

function keyfileArgument(text) {
  const m = (text || '').match(/--keyfile\b(?:\s*=?\s*)("([^"]*)"|'([^']*)'|([^\s;|&"']+))/i);
  if (!m) return null;
  return m[2] ?? m[3] ?? m[4] ?? null;
}

function keyfileArgReferencesKeyPath(text) {
  const arg = keyfileArgument(text);
  if (!arg) return false;
  const needles = keyPathNeedles();
  if (needles.has(arg)) return true;
  try {
    if (path.resolve(os.homedir(), arg.replace(/^~\//, '')) === abs) return true;
  } catch {
    // ignore
  }
  return false;
}

function signerKeyfileException(text) {
  if (!referencesKeyPath(text)) return false;
  if (referencesRawKeyCli(text)) return false;
  if (hasDisallowedShellStructure(text)) return false;
  const tokens = tokenizeCommand(text);
  if (!isSignerExecutable(tokens[0], tokens[1])) return false;
  if (!/--keyfile\b/i.test(text)) return false;
  if (!keyfileArgReferencesKeyPath(text)) return false;
  return allKeyPathRefsAreKeyfileValues(text);
}

function collectPreToolText(event) {
  const chunks = [];
  if (event.tool_input !== undefined) chunks.push(event.tool_input);
  const profile = event.tool_profile;
  if (profile && profile.input !== undefined) {
    chunks.push(profile.input);
    if (profile.name === 'shell' && profile.input.command) {
      chunks.push(profile.input.command);
    }
    if (profile.name === 'mcp' && profile.input.arguments) {
      chunks.push(profile.input.arguments);
    }
  }
  return textBlob(chunks);
}

function shellCommandsFromEvent(event) {
  const cmds = [];
  const profile = event.tool_profile;
  if (profile?.name === 'shell' && typeof profile.input?.command === 'string') {
    cmds.push(profile.input.command);
  }
  return cmds;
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
  if (referencesKeyPath(text)) {
    const shellCmds = shellCommandsFromEvent(event);
    if (shellCmds.length === 1 && signerKeyfileException(shellCmds[0])) return;
    denyPreToolUse();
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
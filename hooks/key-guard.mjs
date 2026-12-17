import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const DENY_REASON =
  'This tool call would expose the nostr-auth plugin master signing key. That secret must never enter the conversation. The bundled signer reads the key file itself; use nostr-auth / nostr_auth.js instead of reading the file or passing --key.';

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

function isBundledSignerCommand(text) {
  if (!text) return false;
  if (/\bnostr-auth\b/.test(text)) return true;
  if (/nostr_auth\.js/.test(text)) return true;
  if (/skills\/nostr-auth\/scripts\/nostr_auth\.js/.test(text)) return true;
  return false;
}

function signerKeyfileException(text) {
  if (!isBundledSignerCommand(text)) return false;
  if (!/--keyfile\b/.test(text)) return false;
  if (!referencesKeyPath(text)) return false;
  if (referencesRawKeyCli(text)) return false;
  return true;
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

function denyPreToolUse() {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: DENY_REASON }));
}

function handlePreToolUse(event) {
  const text = collectPreToolText(event);
  if (referencesRawKeyCli(text)) {
    denyPreToolUse();
    return;
  }
  if (referencesKeyPath(text)) {
    if (signerKeyfileException(text)) return;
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
      return;
    }
  } catch {
    // no opinion on internal errors
  }
}

main();
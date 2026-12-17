import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { encode: bech32Encode } = require('../lib/bech32.js');

const ROOT = path.join(__dirname, '..');
const HANDLER = path.join(ROOT, 'hooks', 'key-guard.mjs');
const FAKE_HEX = '0123456789abcdef'.repeat(4);
const DENY = {
  decision: 'deny',
  reason:
    'This tool call would expose the nostr-auth plugin master signing key. That secret must never enter the conversation. The bundled signer reads the key file itself; use nostr-auth / nostr_auth.js instead of reading the file or passing --key.',
};

const POST_WARN = {
  additional_context:
    'The tool output appears to contain the nostr-auth plugin master signing key. Do not repeat, store, log, or commit it. Tell the user so they can rotate the key.',
};

let tmpHome;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nostr-key-guard-'));
  const keyPath = path.join(tmpHome, '.config', 'nostr-auth', 'master.key');
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, `${FAKE_HEX}\n`, { mode: 0o600 });
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function keyPathInHome() {
  return path.join(tmpHome, '.config', 'nostr-auth', 'master.key');
}

function runHook(stdin, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HANDLER], {
      cwd: ROOT,
      env: { ...process.env, HOME: tmpHome, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.stdin.write(stdin);
    child.stdin.end();
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function assertNoSecretLeak(result) {
  expect(result.stdout.toLowerCase()).not.toContain(FAKE_HEX);
  expect(result.stderr.toLowerCase()).not.toContain(FAKE_HEX);
}

function expectDenyOutput(result) {
  const parsed = JSON.parse(result.stdout);
  expect(parsed.decision).toBe(DENY.decision);
  expect(parsed.reason).toBe(DENY.reason);
}

function basePost(overrides = {}) {
  return {
    hook_event_name: 'PostToolUse',
    session_id: 's',
    cwd: '/tmp',
    tool_use_id: 't',
    tool_name: 'x',
    tool_input: {},
    tool_result: '',
    ...overrides,
  };
}

function basePre(overrides = {}) {
  return {
    hook_event_name: 'PreToolUse',
    session_id: 's',
    cwd: '/tmp',
    tool_use_id: 't',
    tool_name: 'x',
    tool_input: {},
    ...overrides,
  };
}

describe('key-guard hook handler', () => {
  it('exits 0 with no output on malformed stdin', async () => {
    const result = await runHook('not json {{{');
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('denies file.read on the master secret path', async () => {
    const event = basePre({
      tool_profile: {
        name: 'file.read',
        input: { path: keyPathInHome() },
      },
    });
    const result = await runHook(JSON.stringify(event));
    expect(result.status).toBe(0);
    expectDenyOutput(result);
    assertNoSecretLeak(result);
  });

  const decoyKeyPath = '/tmp/.config/nostr-auth/master.key';

  it('does not deny file.read of a decoy path that only shares the relative spelling', async () => {
    const event = basePre({
      tool_profile: {
        name: 'file.read',
        input: { path: decoyKeyPath },
      },
    });
    const result = await runHook(JSON.stringify(event));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    assertNoSecretLeak(result);
  });

  it('does not deny mcp argument leaf set to the decoy path', async () => {
    const event = basePre({
      tool_profile: {
        name: 'mcp',
        input: { arguments: { path: decoyKeyPath } },
      },
    });
    const result = await runHook(JSON.stringify(event));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    assertNoSecretLeak(result);
  });

  it('does not deny tool_input path set to the decoy path', async () => {
    const event = basePre({
      tool_input: { path: decoyKeyPath },
    });
    const result = await runHook(JSON.stringify(event));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    assertNoSecretLeak(result);
  });

  for (const [label, operations] of [
    ['write', [{ kind: 'write', path: decoyKeyPath }]],
    ['move from decoy path', [{ kind: 'move', from: decoyKeyPath, to: '/tmp/other.key' }]],
    ['move to decoy path', [{ kind: 'move', from: '/tmp/other.key', to: decoyKeyPath }]],
  ]) {
    it(`does not deny file.modify ${label} on the decoy path`, async () => {
      const event = basePre({
        tool_profile: {
          name: 'file.modify',
          input: { operations },
        },
      });
      const result = await runHook(JSON.stringify(event));
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      assertNoSecretLeak(result);
    });
  }

  it('denies shell cat of the default master secret path', async () => {
    const event = basePre({
      tool_profile: {
        name: 'shell',
        input: { command: 'cat ~/.config/nostr-auth/master.key' },
      },
    });
    const result = await runHook(JSON.stringify(event));
    expectDenyOutput(result);
    assertNoSecretLeak(result);
  });

  it('denies when native tool_input alone references the key file', async () => {
    const event = basePre({
      tool_input: { path: '~/.config/nostr-auth/master.key' },
    });
    const result = await runHook(JSON.stringify(event));
    expectDenyOutput(result);
    assertNoSecretLeak(result);
  });

  it('denies --key with 64 hex characters', async () => {
    for (const flag of [`--key ${FAKE_HEX}`, `--key=${FAKE_HEX}`, `--KEY ${FAKE_HEX.toUpperCase()}`]) {
      const event = basePre({
        tool_profile: { name: 'shell', input: { command: `node foo.js ${flag}` } },
      });
      const result = await runHook(JSON.stringify(event));
      expectDenyOutput(result);
      assertNoSecretLeak(result);
    }
  });

  it('allows the bundled signer with --keyfile pointing at the master secret path', async () => {
    const cmd = `node ${path.join(ROOT, 'nostr_auth.js')} nip07 pubkey --keyfile ~/.config/nostr-auth/master.key`;
    const event = basePre({
      tool_profile: { name: 'shell', input: { command: cmd } },
    });
    const result = await runHook(JSON.stringify(event));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    assertNoSecretLeak(result);
  });

  const keyPathTilde = '~/.config/nostr-auth/master.key';

  for (const [label, operations] of [
    ['write', [{ kind: 'write', path: keyPathTilde }]],
    ['edit', [{ kind: 'edit', path: keyPathTilde }]],
    ['delete', [{ kind: 'delete', path: keyPathTilde }]],
    ['move from master secret path', [{ kind: 'move', from: keyPathTilde, to: '/tmp/other.key' }]],
    [
      'move to master secret path',
      [{ kind: 'move', from: '/tmp/other.key', to: keyPathTilde }],
    ],
  ]) {
    it(`denies file.modify ${label} on the profile without tool_input`, async () => {
      const event = basePre({
        tool_input: {},
        tool_profile: {
          name: 'file.modify',
          input: { operations },
        },
      });
      const result = await runHook(JSON.stringify(event));
      expectDenyOutput(result);
      assertNoSecretLeak(result);
    });
  }

  it('warns when PostToolUse result contains lowercase hex secret', async () => {
    const event = basePost({ tool_result: `prefix ${FAKE_HEX} suffix` });
    const result = await runHook(JSON.stringify(event));
    expect(JSON.parse(result.stdout)).toEqual(POST_WARN);
    assertNoSecretLeak(result);
  });

  it('warns when PostToolUse result contains uppercase hex secret', async () => {
    const event = basePost({ tool_result: FAKE_HEX.toUpperCase() });
    const result = await runHook(JSON.stringify(event));
    expect(JSON.parse(result.stdout)).toEqual(POST_WARN);
    assertNoSecretLeak(result);
  });

  it('warns when PostToolUse result contains the nsec encoding', async () => {
    const nsec = bech32Encode('nsec', Buffer.from(FAKE_HEX, 'hex'));
    const event = basePost({ tool_result: `leaked: ${nsec}` });
    const result = await runHook(JSON.stringify(event));
    expect(JSON.parse(result.stdout)).toEqual(POST_WARN);
    assertNoSecretLeak(result);
  });

  it('warns when PostToolUse result contains the nsec encoding in uppercase', async () => {
    const nsec = bech32Encode('nsec', Buffer.from(FAKE_HEX, 'hex'));
    const event = basePost({ tool_result: nsec.toUpperCase() });
    const result = await runHook(JSON.stringify(event));
    expect(JSON.parse(result.stdout)).toEqual(POST_WARN);
    assertNoSecretLeak(result);
  });

  it('has no PostToolUse opinion when the master secret file is missing', async () => {
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'nostr-key-guard-empty-'));
    try {
      const event = basePost({ tool_result: FAKE_HEX });
      const result = await runHook(JSON.stringify(event), { HOME: emptyHome });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('');
      assertNoSecretLeak(result);
    } finally {
      fs.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it('has no opinion on an unrelated shell command', async () => {
    const event = basePre({
      tool_profile: { name: 'shell', input: { command: 'echo hello' } },
    });
    const result = await runHook(JSON.stringify(event));
    expect(result.stdout).toBe('');
    assertNoSecretLeak(result);
  });

  describe('per-source PreToolUse judgement (#20, #22)', () => {
    const silentShell = (command) => ({
      tool_profile: { name: 'shell', input: { command } },
    });
    const silentToolInputOnly = (command) => ({ tool_input: command });
    const silentToolInputCommand = (command) => ({ tool_input: { command } });

    const cases = [
      {
        name: 'nostr-auth bin with tilde keyfile (shell profile)',
        event: silentShell('nostr-auth nip07 pubkey --keyfile ~/.config/nostr-auth/master.key'),
        silent: true,
      },
      {
        name: 'nostr-auth bin with home-relative keyfile path',
        event: silentShell('nostr-auth --keyfile ./.config/nostr-auth/master.key'),
        silent: true,
      },
      {
        name: 'later --keyfile holds the master secret path',
        event: silentShell(
          'nostr-auth --keyfile /tmp/other --keyfile ~/.config/nostr-auth/master.key',
        ),
        silent: true,
      },
      {
        name: 'node skills signer with $HOME keyfile',
        event: silentShell(
          'node skills/nostr-auth/scripts/nostr_auth.js nip07 pubkey --keyfile=$HOME/.config/nostr-auth/master.key',
        ),
        silent: true,
      },
      {
        name: 'signer command only in native tool_input string',
        event: silentToolInputOnly(
          'nostr-auth nip07 pubkey --keyfile ~/.config/nostr-auth/master.key',
        ),
        silent: true,
      },
      {
        name: 'signer on tool_input.command with bare keyfile path',
        event: silentToolInputCommand(
          'nostr-auth nip07 pubkey --keyfile ~/.config/nostr-auth/master.key',
        ),
        silent: true,
      },
      {
        name: 'signer on tool_input.command with double-quoted keyfile path',
        event: silentToolInputCommand(
          'nostr-auth nip07 pubkey --keyfile "~/.config/nostr-auth/master.key"',
        ),
        silent: true,
      },
      {
        name: 'signer on tool_input.command with single-quoted keyfile path',
        event: silentToolInputCommand(
          "nostr-auth nip07 pubkey --keyfile '~/.config/nostr-auth/master.key'",
        ),
        silent: true,
      },
      {
        name: 'nested tool_input.command with double-quoted keyfile path',
        event: {
          tool_input: {
            wrapper: {
              command:
                'nostr-auth nip07 pubkey --keyfile "~/.config/nostr-auth/master.key"',
            },
          },
        },
        silent: true,
      },
      {
        name: 'fake nostr-auth path is not the bin token',
        event: silentShell('/tmp/nostr-auth --keyfile ~/.config/nostr-auth/master.key'),
        silent: false,
      },
      {
        name: 'relative fake nostr-auth path is not the bin token',
        event: silentShell('./nostr-auth --keyfile ~/.config/nostr-auth/master.key'),
        silent: false,
      },
      {
        name: 'passing shell profile does not skip tool_input cat of key path',
        event: {
          tool_input: { command: 'cat ~/.config/nostr-auth/master.key' },
          tool_profile: silentShell(
            'nostr-auth nip07 pubkey --keyfile ~/.config/nostr-auth/master.key',
          ).tool_profile,
        },
        silent: false,
      },
      {
        name: 'echo disguised as signer',
        event: silentShell('echo nostr-auth --keyfile ~/.config/nostr-auth/master.key'),
        silent: false,
      },
      {
        name: 'cp key onto signer-looking filename',
        event: silentShell(
          'cp ~/.config/nostr-auth/master.key ./nostr_auth.js --keyfile ~/.config/nostr-auth/master.key',
        ),
        silent: false,
      },
      {
        name: 'curl chained with && to signer',
        event: silentShell('curl x && node nostr_auth.js --keyfile ~/.config/nostr-auth/master.key'),
        silent: false,
      },
      {
        name: 'command substitution reading master secret',
        event: silentShell(
          'node nostr_auth.js --keyfile ~/.config/nostr-auth/master.key $(cat ~/.config/nostr-auth/master.key)',
        ),
        silent: false,
      },
      {
        name: 'signer with keyfile and a separate read of the master secret path',
        event: silentShell(
          'node nostr_auth.js --keyfile ~/.config/nostr-auth/master.key cat ~/.config/nostr-auth/master.key',
        ),
        silent: false,
      },
      {
        name: 'cat of key path with --keyfile aimed elsewhere',
        event: silentShell('cat ~/.config/nostr-auth/master.key --keyfile /tmp/other'),
        silent: false,
      },
      {
        name: 'cat before signer with semicolon',
        event: silentShell(
          'cat ~/.config/nostr-auth/master.key; node nostr_auth.js nip07 pubkey --keyfile ~/.config/nostr-auth/master.key',
        ),
        silent: false,
      },
    ];

    for (const joiner of ['&&', '||', '|', '&']) {
      cases.push({
        name: `cat chained with ${joiner} to signer`,
        event: silentShell(
          `cat ~/.config/nostr-auth/master.key ${joiner} node nostr_auth.js --keyfile ~/.config/nostr-auth/master.key`,
        ),
        silent: false,
      });
    }

    it.each(cases)('$name', async ({ event, silent }) => {
      const payload = basePre(event);
      const result = await runHook(JSON.stringify(payload));
      expect(result.status).toBe(0);
      if (silent) {
        expect(result.stdout).toBe('');
      } else {
        expectDenyOutput(result);
      }
      assertNoSecretLeak(result);
    });
  });
});
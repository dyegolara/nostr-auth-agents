import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures', 'agent-plugins-1.1.0');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function validateManifest(manifestRel, schemaFile) {
  const schema = JSON.parse(fs.readFileSync(path.join(FIXTURES, schemaFile), 'utf8'));
  const ajv = new Ajv2020({ strict: false });
  const validate = ajv.compile(schema);
  const manifest = readJSON(manifestRel);
  const ok = validate(manifest);
  if (!ok) {
    throw new Error(`${manifestRel}: ${ajv.errorsText(validate.errors)}`);
  }
}

describe('Agent Plugins 1.1.0 package', () => {
  it('validates plugin.json, mcp.json, and hooks.json against vendored schemas', () => {
    validateManifest('plugin.json', 'plugin.schema.json');
    validateManifest('mcp.json', 'mcp.schema.json');
    validateManifest('hooks.json', 'hooks.schema.json');
  });

  it('keeps VERSION, package.json, lockfile, and all plugin manifests on the same version', () => {
    const version = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    const pkg = readJSON('package.json');
    const lock = readJSON('package-lock.json');
    expect(pkg.version).toBe(version);
    expect(lock.version).toBe(version);
    expect(lock.packages[''].version).toBe(version);
    const manifestPaths = [
      'plugin.json',
      '.claude-plugin/plugin.json',
      '.codex-plugin/plugin.json',
      '.cursor-plugin/plugin.json',
      'openclaw.plugin.json',
    ];
    for (const rel of manifestPaths) {
      expect(readJSON(rel).version).toBe(version);
    }
  });

  it('starts CHANGELOG with a 1.1.0 section', () => {
    const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
    expect(changelog).toMatch(/^# Changelog\n\n## 1\.1\.0\n/);
  });
});
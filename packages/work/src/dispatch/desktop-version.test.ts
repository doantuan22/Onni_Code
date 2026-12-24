import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = (name: string) => new URL(`../../../desktop/scripts/${name}`, import.meta.url).href;
const { nextBuildVersion, writeBuildVersion } = await import(script('build-version.mjs'));
const { stampEngineVersion } = await import(script('stage-engine.mjs'));
const desktop = fileURLToPath(new URL('../../../desktop/', import.meta.url));

describe('desktop package version', () => {
  let root: string | undefined;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = undefined; });

  it('starts at 0.1 and moves by one tenth per build', () => {
    expect(nextBuildVersion('0.0.0')).toBe('0.1.0');
    expect(nextBuildVersion('0.1.0')).toBe('0.2.0');
    expect(nextBuildVersion('0.9.0')).toBe('1.0.0');
  });

  it('writes one version to every package file and stamps the engine with it', () => {
    root = mkdtempSync(join(tmpdir(), 'onni-version-'));
    const files = ['package.json', 'package-lock.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock'];
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      cpSync(join(desktop, file), join(root, file));
    }
    writeBuildVersion(root, '7.3.0');
    for (const file of files) expect(readFileSync(join(root, file), 'utf8'), file).toContain('7.3.0');

    const engine = join(root, 'engine.json');
    writeFileSync(engine, '{"name":"@onni/work","version":"0.1.0"}');
    expect(stampEngineVersion(engine, join(root, 'package.json'))).toBe('7.3.0');
    expect(JSON.parse(readFileSync(engine, 'utf8'))).toEqual({ name: '@onni/work', version: '7.3.0' });
  });
});

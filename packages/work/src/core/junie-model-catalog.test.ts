import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { discoverJunieModels } from './junie-model-catalog.ts';

const mockBin = fileURLToPath(new URL('../../scripts/mock-junie-acp.mjs', import.meta.url));
const MODELS = [{ id: 'v1:model:junie:sonnet', label: 'Sonnet', description: 'Balanced' }];

function fakeChild(startupStderr = ''): {
  child: ChildProcessWithoutNullStreams;
  close(): void;
} {
  const proc = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough({ highWaterMark: 64 });
  const responses = [
    { jsonrpc: '2.0', id: 1, result: { authMethods: [] } },
    {
      jsonrpc: '2.0', id: 2,
      result: { configOptions: [{ id: 'model', options: [
        { value: MODELS[0]!.id, name: MODELS[0]!.label, description: MODELS[0]!.description },
      ] }] },
    },
  ];
  let input = '';
  stdin.setEncoding('utf8');
  stdin.on('data', (chunk: string) => {
    input += chunk;
    let newline: number;
    while ((newline = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      if (!line) continue;
      const response = responses.shift();
      if (response === undefined) continue;
      queueMicrotask(() => {
        const send = () => { stdout.write(`${JSON.stringify(response)}\n`); };
        if (startupStderr) {
          const diagnostics = startupStderr;
          startupStderr = '';
          // Startup cannot answer initialize until its diagnostic write has drained.
          stderr.write(diagnostics, (error) => { if (!error) send(); });
        } else {
          send();
        }
      });
    }
  });
  Object.assign(proc, {
    stdin, stdout, stderr, exitCode: null, signalCode: null, killed: false,
    kill: () => true,
  });
  return {
    child: proc as unknown as ChildProcessWithoutNullStreams,
    close() {
      Object.assign(proc, { exitCode: 0 });
      proc.emit('exit', 0);
      stdout.end();
      stderr.destroy();
    },
  };
}

describe('discoverJunieModels', () => {
  it('drains startup stderr before the CLI can answer initialize', async () => {
    const fake = fakeChild('startup warning\n'.repeat(256));
    try {
      await expect(discoverJunieModels({ cwd: '/repo', timeoutMs: 1_000, spawn: () => fake.child }))
        .resolves.toEqual(MODELS);
      expect(fake.child.stderr.readableLength).toBe(0);
    } finally {
      fake.close();
    }
  });

  it('ignores stderr stream errors during discovery teardown', async () => {
    const fake = fakeChild();
    try {
      await expect(discoverJunieModels({ cwd: '/repo', spawn: () => fake.child })).resolves.toEqual(MODELS);
      expect(() => fake.child.stderr.emit('error', new Error('diagnostic pipe failed'))).not.toThrow();
    } finally {
      fake.close();
    }
  });

  it('reads model choices from ACP session config options and closes the short-lived process', async () => {
    await expect(discoverJunieModels({ bin: mockBin, cwd: process.cwd() })).resolves.toEqual([
      { id: 'v1:model:junie:sonnet', label: 'Sonnet', description: 'Balanced' },
      { id: 'v1:model:junie:opus', label: 'Opus', description: 'Reasoning' },
    ]);
  }, 15_000);
});
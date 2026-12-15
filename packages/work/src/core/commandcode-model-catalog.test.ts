import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { discoverCommandCodeModels, parseCommandCodeModels } from './commandcode-model-catalog.ts';

const mockBin = fileURLToPath(new URL('../../scripts/mock-commandcode-acp.mjs', import.meta.url));

describe('discoverCommandCodeModels', () => {
  it('reads model choices from the ACP session/new models payload and closes the short-lived process', async () => {
    await expect(discoverCommandCodeModels({ bin: mockBin, cwd: process.cwd() })).resolves.toEqual([
      {
        id: 'deepseek/deepseek-v4.1-flash',
        label: 'DeepSeek V4.1 Flash',
        description: 'V4.1 hybrid-attention reasoning with vision (default)',
      },
      {
        id: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        description: 'best combo of speed & intelligence',
      },
      {
        id: 'openai/gpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        description: 'OpenAI flagship for complex coding',
      },
    ]);
  }, 15_000);

  it('rejects an answer without a models block instead of reporting an empty catalog', () => {
    expect(() => parseCommandCodeModels({ sessionId: 'x' })).toThrow(/no model list/);
  });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { parseStructured } from '../../src/structured.js';

test('parseStructured reads an object out of a fenced answer', () => {
  const schema = z.object({
    title: z.string().optional(),
    steps: z.array(z.object({ name: z.string() })),
  });
  const parsed = parseStructured(
    '```json\n{"title":"fix-and-review","steps":[{"name":"Implement"}]}\n```',
    schema,
  );
  assert.deepEqual(parsed, { title: 'fix-and-review', steps: [{ name: 'Implement' }] });
});

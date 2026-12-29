import { expect, it } from 'vitest';
import { vitestLane } from '../../../scripts/vitest-global-setup.ts';

it('reserves the targeted lane for one to six explicit test files', () => {
  const six = Array.from({ length: 6 }, (_, i) => `src/${i}.test.ts`);
  expect(vitestLane(['run', 'src\\ui.test.tsx', '--maxWorkers=2'])).toBe('targeted');
  expect(vitestLane(['--run', '-u', '--maxWorkers', '2', ...six])).toBe('targeted');
  expect(vitestLane([...six, 'extra.test.ts'])).toBe('wide');
});

it('keeps unfiltered, ambiguous and mixed runs in the wide lane', () => {
  for (const args of [[], ['run'], ['--config', 'x.test.ts'], ['a.test.ts', 'src/'], ['src/*.test.ts'], ['x.test.ts', 'foo']]) {
    expect(vitestLane(args)).toBe('wide');
  }
});

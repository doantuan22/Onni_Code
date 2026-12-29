import { expect, it } from 'vitest';
import { pairIdleGate } from './gates.ts';
import { classifyResearch, emptyResearch, researchGate } from './research.ts';

it('classifies raw v1 calls once, including ACP fallback titles and nested MCP tools', () => {
  const cases: Record<string, [string, unknown][]> = {
    web: [
      ['WebSearch', {}], ['webFetch', {}], ['search_web', {}], ['read_url_content', {}],
      ['Agent', { subagent_type: 'web-fetch' }], ['Task', { subagent_type: 'web-fetch' }],
      ['mcpToolCall', { server: 'brave', tool: 'brave_web_search' }], ['mcp__tavily__search', {}],
      ['commandExecution', { command: 'rg a; curl https://example.org' }],
      ['run_command', { CommandLine: 'Invoke-WebRequest https://example.org' }], ['execute', { title: 'Ran wget x' }],
      ['tool', { title: 'Web Search: weather' }],
    ],
    local: [
      ['Read', {}], ['grep', {}], ['Glob', {}], ['view_file', {}], ['grep_search', {}],
      ['read_file', {}], ['read_directory', {}], ['tool', { title: 'Read: src/a' }],
      ['Bash', { command: 'cd src && rg x | head' }], ['shell', { command: 'sed -n 1p a' }],
      ['powershell', { command: 'Get-Content a | Select-String x' }],
      ['commandExecution', { command: '/bin/bash -lc "cat src/a"' }],
    ],
    native: [
      ['Agent', { subagent_type: 'Explore' }], ['Task', {}], ['invoke_subagent', {}], ['collabAgentToolCall', { tool: 'spawnAgent' }],
      ['collabToolCall', { operation: 'spawn_agent' }],
    ],
    none: [
      ['TaskList', {}], ['collabAgentToolCall', { tool: 'wait' }], ['dispatch_create', {}],
      ['Read', { file_path: 'C:\\.ai\\onni\\dispatch\\root\\units\\x\\report-full.md' }],
      ['Bash', { command: 'cat "$ONNI_TREE_DIR/inbox/root/a.md"' }], ['shell', { command: 'Get-Content $env:ONNI_HANDOFF_FILE' }],
      ...['git grep x', 'git status | head', 'npm run build', 'sed -i s/a/b/ a', 'echo curl', 'onni task list', 'npm test -- rg']
        .map((command): [string, unknown] => ['Bash', { command }]),
    ],
  };
  for (const [kind, calls] of Object.entries(cases)) {
    for (const [tool, input] of calls) expect(classifyResearch({ tool, input }), JSON.stringify([tool, input])).toBe(kind);
  }
});

it('uses weighted thresholds and a strict worker-credit margin, including pair idle completion', () => {
  for (const intensity of [undefined, 'deep', 'fast'] as const) {
    const limit = intensity === 'deep' ? 24 : 40;
    const gate = (score: number, credit = 0) =>
      researchGate({ ...emptyResearch, local: score - 4, web: 1 }, intensity, credit);
    expect(gate(limit - 1).warn).toBe(false);
    expect(gate(limit).warn).toBe(true);
    expect(gate(limit * 2 - 1).breach).toBe(false);
    expect(gate(limit * 2).breach).toBe(true);
    expect(gate(limit * 2, limit).breach).toBe(false);
    expect(gate(limit * 2 + 1, limit).breach).toBe(true);
  }
  const research = { ...emptyResearch, native: 1 };
  expect(researchGate(research, undefined, 12).breach).toBe(false);
  expect(pairIdleGate([], { dispatch: { rootRunId: 'm', research } }).allow).toBe(false);
});

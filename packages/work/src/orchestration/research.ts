import type { Intensity, RunDispatch } from '@onni/contract';

export type Research = NonNullable<RunDispatch['research']>;
export const emptyResearch = { local: 0, web: 0, native: 0, warned: false };
export const researchSizing = 'SIMPLE: a narrow answer, or the reading a small job needs. COMPLEX even with zero edits: broad research, comparison, review or document work across many sources or 2+ independent questions.';
export const researchPolicy = `${researchSizing} Give source groups to --kind investigate workers first; check and synthesize their findings. Native subagents are not workers.`;
type Lookup = 'web' | 'local' | 'native' | 'none';

function coordination(text: string): boolean {
  return /ONNI_HANDOFF_FILE|(?:\bdispatch|ONNI_TREE_DIR)\/[^;\n]*(?:inbox\/|report(?:-full)?\.md)|\bhandoff\.md\b/i.test(text.replaceAll('\\', '/'));
}

/** One lookup per command, even when piped. Ignore arguments (e.g. `git grep`, `echo curl`). */
function shell(command: string): Lookup {
  let local = false;
  const script = command.replace(/^(?:[^\n;|&]*[\\/])?(?:pwsh|powershell|bash|sh)(?:\.exe)?\s+(?:-\w+\s+)*-(?:c|lc|command)\s+['"]?/i, '');
  // A filter on Git/test output or on a worker report isn't a fresh source.
  for (const segment of script.split(/(?:[;&\n]+|\|\|)/)) {
    const line = segment.trimStart();
    if (/^(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)(?:\.exe)?(?:\s|$)/i.test(line)) return 'web';
    if (/^(?:rg|grep|cat|head|tail|find|ls|sed|get-content|select-string)(?:\.exe)?(?:\s|$)/i.test(line)
      && !/^sed\s+.*(?:-i|--in-place)\b/i.test(line) && !/^cat\s*>/.test(line) && !coordination(line)) local = true;
    if (/\|\s*(?:curl|wget|invoke-webrequest|invoke-restmethod)(?:\.exe)?(?:\s|$)/i.test(line)) return 'web';
  }
  return local ? 'local' : 'none';
}

/** v1 names are runner-specific; ACP sometimes supplies only a human-readable title. */
export function classifyResearch({ tool, input }: { tool: string; input: unknown }): Lookup {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const title = String(args.title ?? '');
  const label = /^(?:tool|other|unknown)$/i.test(tool) ? title : tool;
  const name = label.split(': ')[0]!.toLowerCase().replace(/[-_ ]/g, '');
  if (/^(?:collabagenttoolcall|collabtoolcall)$/.test(name)) {
    return /^spawn(?:_?agent)?$/i.test(String(args.tool ?? args.operation)) ? 'native' : 'none';
  }
  // Some runners wrap a single WebFetch in the Agent/Task envelope.
  if ((name === 'agent' || name === 'task') && (args.subagent_type ?? args.subagentType) === 'web-fetch') return 'web';
  if (/^(?:agent|task|subagent|spawnagent|invokesubagent|runsubagent)$/.test(name)) return 'native';
  if (/^(?:bash|shell|commandexecution|execute|executecommand|runcommand|powershell|terminal|runinterminal)$/.test(name)) {
    const cmd = args.command ?? args.CommandLine ?? args.cmd ?? (typeof input === 'string' ? input : title || label);
    return shell((Array.isArray(cmd) ? cmd.join(' ') : String(cmd)).replace(/^(?:ran|run|bash|shell|execute|command)(?::|\s)\s*/i, ''));
  }
  const mcp = name.startsWith('mcp') || !!args.server;
  const key = mcp ? `${name}${args.server ?? ''}${args.tool ?? ''}`.toLowerCase().replace(/[-_ ]/g, '') : name;
  if (/^(?:onnitask|dispatch)|onnidispatch/.test(key)) return 'none';
  if (/websearch|searchweb|webfetch|fetchweb|readurl|fetchurl|openurl|searchtheweb/.test(key)
    || name === 'fetch' || (mcp && /search|fetch|browse|crawl|scrape/.test(key))
    || /^(?:web search|search (?:the )?web|fetch https?:)/i.test(title)) return 'web';
  const target = args.file_path ?? args.filePath ?? args.AbsolutePath ?? args.path ?? args.SearchPath ?? args.DirectoryPath ?? input;
  if (coordination(`${tool} ${title} ${typeof target === 'string' ? target : ''}`)) return 'none';
  if (/^(?:read|readfile|readfiles|readresource|viewfile|viewfileoutline|grep|grepsearch|glob|globsearch|search|searchfiles|list|ls|listdir|listfiles|listdirectory|readdirectory|findbyname|codesearch|codebasesearch|filesearch|textsearch)$/.test(name)
    || /^(?:read|search|grep|glob|list|view file)[:\s]/i.test(label)) return 'local';
  return 'none';
}

export function researchScore(r: Research = emptyResearch): number {
  return r.local + 4 * r.web;
}

export function researchGate(r: Research, intensity: Intensity | undefined, credit = 0, pair = false) {
  const score = researchScore(r);
  // Reading the code a small fix needs is not research. Deep mode hands sources over sooner.
  const limit = intensity === 'deep' ? 24 : 40;
  const native = r.native > 0 && credit === 0;
  return {
    warn: !r.warned && (native || score >= credit + limit),
    breach: native || (score >= limit * 2 && score > credit + limit),
    message: `Manager research: ${r.local} local, ${r.web} web, ${r.native} native spawns; worker credit ${credit}. Native subagents are not workers. Dispatch source groups with onni task create --kind ${pair ? 'review (one read-only order at a time)' : 'investigate'}, then check and synthesize their reports.`,
  };
}

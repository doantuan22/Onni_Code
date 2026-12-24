import { CONTROL_CHARS_RE } from '../workspace/agent-accounts.ts';

export interface OpenUrlLaunch {
  bin: string;
  args: string[];
}

/**
 * Build the shell-free browser launcher command for `url`.
 * On Windows, launches `rundll32.exe url.dll,FileProtocolHandler <url>` directly
 * instead of `cmd /c start`, avoiding `cmd.exe` metacharacter parsing (BatBadBut).
 */
export function openUrlCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): OpenUrlLaunch | null {
  if (CONTROL_CHARS_RE.test(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (platform === 'darwin') return { bin: 'open', args: [parsed.href] };
  if (platform === 'win32') {
    return { bin: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', parsed.href] };
  }
  return { bin: 'xdg-open', args: [parsed.href] };
}

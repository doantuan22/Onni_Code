import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { lowerPriority, spawnTaskProcess } from './task-process-spawn.ts';

async function output(child: ReturnType<typeof spawn>) {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdin?.on('error', () => {});
  child.stdin?.end();
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('task CPU priority', () => {
  it('tolerates denied priority changes and skips opted-out or failed spawns', () => {
    const set = vi.spyOn(os, 'setPriority').mockImplementation(() => { throw new Error('denied'); });
    try {
      lowerPriority({ pid: undefined });
      lowerPriority({ pid: 123 }, { ONNI_CPU_LIMITS: '0' });
      expect(set).not.toHaveBeenCalled();
      lowerPriority({ pid: 123 }, { ONNI_CPU_LIMITS: '1' });
      expect(set).toHaveBeenCalledWith(123, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } finally {
      set.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('passes below-normal priority through the Windows job to grandchildren', async () => {
    const probe = `console.log(require('node:os').getPriority())`;
    const agent = `require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(probe)}], { stdio: 'inherit', windowsHide: true, timeout: 5000 })`;
    const result = await output(spawnTaskProcess(process.execPath, ['-e', agent], {
      env: { ...process.env, ONNI_TASK_ID: 'priority-probe', ONNI_CPU_LIMITS: '1' },
      timeout: 12_000,
    }));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(String(os.constants.priority.PRIORITY_BELOW_NORMAL));
  }, 15_000);
});

describe('Windows task executable resolution (2026-11-20 launch audit)', () => {
  it('resolves a bare native command on the child PATH before entering the job', async () => {
    if (process.platform !== 'win32') return;
    const child = spawnTaskProcess(path.basename(process.execPath), ['-e', 'process.stdout.write("ready")'], {
      cwd: tmpdir(), env: { ...process.env, PATH: path.dirname(process.execPath), ONNI_TASK_ID: 'launch-audit-native' },
    });
    expect(await output(child)).toEqual({ code: 0, stdout: 'ready', stderr: '' });
  }, 15_000);

  it('unwraps a relative npm shim in the child cwd and preserves literal arguments', async () => {
    if (process.platform !== 'win32') return;
    const dir = mkdtempSync(path.join(tmpdir(), 'onni launch '));
    try {
      writeFileSync(path.join(dir, 'agent.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
      writeFileSync(path.join(dir, 'agent.cmd'), '@echo off\r\nnode "%~dp0\\agent.js" %*');
      const args = ['space here', 'a&b', '$(echo nope)', 'a"b', 'trailing\\'];
      const result = await output(spawnTaskProcess('./agent.cmd', args, {
        cwd: dir, env: { ...process.env, ONNI_TASK_ID: 'launch-audit-shim' },
      }));
      expect(result).toEqual({ code: 0, stdout: JSON.stringify(args), stderr: '' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('keeps native error codes and launch context without exposing argv', async () => {
    if (process.platform !== 'win32') return;
    const script = fileURLToPath(new URL('../../scripts/windows-job-spawn.ps1', import.meta.url));
    const file = path.join(tmpdir(), 'onni-definitely-missing-agent.exe');
    const payload = Buffer.from(JSON.stringify({ file, args: ['private-prompt-marker'], cwd: process.cwd() })).toString('base64');
    const result = await output(spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      env: { ...process.env, ONNI_INTERNAL_TASK_JOB_PAYLOAD: payload }, windowsHide: true,
    }));
    expect(result.code).toBe(125);
    expect(result.stderr).toContain('win32=2');
    expect(result.stderr).toContain(file);
    expect(result.stderr).toContain(process.cwd());
    expect(result.stderr).not.toContain('private-prompt-marker');
  }, 15_000);

  it('hides the console window of task processes launched through windows-job-spawn', async () => {
    if (process.platform !== 'win32') return;
    const psCode = [
      // GetStartupInfoW returns borrowed pointers. Marshalling them as strings can free process-owned memory.
      'Add-Type -Name WinInfo -Namespace OnniTest -MemberDefinition \'[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFO { public int cb; public IntPtr lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; } [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern void GetStartupInfoW(out STARTUPINFO lpStartupInfo); [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);\'',
      '$si = New-Object OnniTest.WinInfo+STARTUPINFO',
      '$si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)',
      '[OnniTest.WinInfo]::GetStartupInfoW([ref]$si)',
      '$hwnd = [OnniTest.WinInfo]::GetConsoleWindow()',
      'Write-Output ("flags=" + $si.dwFlags + " show=" + $si.wShowWindow + " visible=" + [OnniTest.WinInfo]::IsWindowVisible($hwnd))',
    ].join('; ');
    const encoded = Buffer.from(psCode, 'utf16le').toString('base64');
    const child = spawnTaskProcess('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      cwd: tmpdir(),
      env: { ...process.env, ONNI_TASK_ID: 'launch-audit-hide-window' },
    });
    const result = await output(child);
    expect(result.code).toBe(0);
    const match = /flags=(\d+) show=(\d+) visible=(True|False)/.exec(result.stdout);
    expect(match).not.toBeNull();
    expect(Number(match![1]) & 0x00000001).toBe(0x00000001); // STARTF_USESHOWWINDOW
    expect(Number(match![2])).toBe(0); // SW_HIDE
    expect(match![3]).toBe('False');
  }, 15_000);

  it('forces detached: false on Windows when ONNI_TASK_ID is unset so children inherit CREATE_NO_WINDOW', async () => {
    if (process.platform !== 'win32') return;
    const psExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const check = [
      'Add-Type -Name WinConsoleProbe -Namespace OnniTest -MemberDefinition \'[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);\'',
      '$h = [OnniTest.WinConsoleProbe]::GetConsoleWindow()',
      '$v = if ($h -ne [IntPtr]::Zero) { [OnniTest.WinConsoleProbe]::IsWindowVisible($h) } else { $false }',
      'Write-Output ("hwnd=" + $h + " visible=" + $v)',
    ].join('; ');
    const inner = `const { spawnSync } = require('node:child_process'); const r = spawnSync(${JSON.stringify(psExe)}, ['-NoProfile', '-Command', ${JSON.stringify(check)}], { encoding: 'utf8' }); process.stdout.write((r.stdout || '').trim()); process.exit(r.status ?? 1);`;
    const env = { ...process.env };
    delete env.ONNI_TASK_ID;
    const child = spawnTaskProcess(process.execPath, ['-e', inner], { cwd: tmpdir(), env, detached: true });
    const result = await output(child);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('hwnd=0 visible=False');
  }, 15_000);
});

import { describe, expect, it } from 'vitest';
import { openUrlCommand } from './open-url.ts';

describe('openUrlCommand (Gap 9)', () => {
  it('launches Windows URLs via rundll32.exe without cmd.exe parsing', () => {
    const launch = openUrlCommand('http://localhost:4321/p/default/', 'win32');
    expect(launch).toEqual({
      bin: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', 'http://localhost:4321/p/default/'],
    });
    expect(launch?.bin.toLowerCase()).not.toContain('cmd');

    const withMeta = openUrlCommand('http://localhost:4321/p/default/?a=1&b=2%25calc', 'win32');
    expect(withMeta?.bin).toBe('rundll32.exe');
    expect(withMeta?.args).toEqual([
      'url.dll,FileProtocolHandler',
      'http://localhost:4321/p/default/?a=1&b=2%25calc',
    ]);
  });

  it('uses open on macOS and xdg-open on Linux', () => {
    expect(openUrlCommand('http://127.0.0.1:4321/p/default/', 'darwin')).toEqual({
      bin: 'open',
      args: ['http://127.0.0.1:4321/p/default/'],
    });
    expect(openUrlCommand('https://example.com/path', 'linux')).toEqual({
      bin: 'xdg-open',
      args: ['https://example.com/path'],
    });
  });

  it('rejects non-http(s) URLs and control characters', () => {
    expect(openUrlCommand('file:///C:/Windows/System32/calc.exe', 'win32')).toBeNull();
    expect(openUrlCommand('javascript:alert(1)', 'win32')).toBeNull();
    expect(openUrlCommand('http://localhost:4321/\r\ncalc', 'win32')).toBeNull();
    expect(openUrlCommand('not a url', 'win32')).toBeNull();
  });
});

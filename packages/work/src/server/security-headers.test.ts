import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { createApp } from './server.ts';
import { apiRequest } from './loopback-request.testkit.ts';

describe('HTTP defense headers (Gap 7)', () => {
  let repoRoot: string;
  let store: RunStore;
  let app: Hono;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'onni-sec-headers-'));
    mkdirSync(join(repoRoot, '.ai/onni'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/onni'));
    app = createApp({ repoRoot, store, manager: {} as RunManager, version: '0.0.0-test' });
  });

  afterEach(() => {
    store.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('adds nosniff, same-origin, and frame-ancestors self (without script/style/frame-src CSP) on the cockpit shell', async () => {
    const res = await app.request('http://127.0.0.1:4321/');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const csp = res.headers.get('content-security-policy');
    expect(csp).toBe("frame-ancestors 'self'");
    expect(csp).not.toContain('script-src');
    expect(csp).not.toContain('style-src');
    expect(csp).not.toContain('frame-src');
  });

  it('adds nosniff and same-origin on API JSON and 404 responses', async () => {
    const listRes = await apiRequest(app, '/api/v1/runs');
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(listRes.headers.get('referrer-policy')).toBe('same-origin');

    const missRes = await apiRequest(app, '/api/v1/does-not-exist');
    expect(missRes.status).toBe(404);
    expect(missRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(missRes.headers.get('referrer-policy')).toBe('same-origin');
  });

  it('preserves /api/v1/health CORS headers on GET and OPTIONS while adding nosniff and same-origin', async () => {
    const preflight = await app.request('http://127.0.0.1:4321/api/v1/health', {
      method: 'OPTIONS',
      headers: { host: '127.0.0.1:4321', origin: 'https://github.com' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET');
    expect(preflight.headers.get('access-control-allow-private-network')).toBe('true');
    expect(preflight.headers.get('x-content-type-options')).toBe('nosniff');
    expect(preflight.headers.get('referrer-policy')).toBe('same-origin');

    const health = await apiRequest(app, '/api/v1/health');
    expect(health.status).toBe(200);
    expect(health.headers.get('access-control-allow-origin')).toBe('*');
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('referrer-policy')).toBe('same-origin');
  });

  it('preserves SSE anti-buffering headers while adding nosniff and same-origin', async () => {
    const controller = new AbortController();
    const res = await app.request('http://127.0.0.1:4321/api/v1/workspace/events', {
      headers: { host: '127.0.0.1:4321' },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    controller.abort();
    await res.body?.cancel().catch(() => {});
  });
});

import { describe, expect, it } from 'vitest';
import { authedFetch, bearerMatches, configuredAuthToken } from './auth-token.ts';

describe('auth token', () => {
  it('is off unless ONNI_AUTH_TOKEN is non-blank', () => {
    expect(configuredAuthToken({})).toBeUndefined();
    expect(configuredAuthToken({ ONNI_AUTH_TOKEN: '  ' })).toBeUndefined();
    expect(configuredAuthToken({ ONNI_AUTH_TOKEN: ' s3 ' })).toBe('s3');
  });
  it('matches only the exact bearer token', () => {
    expect(bearerMatches('Bearer s3', 's3')).toBe(true);
    expect(bearerMatches('bearer s3', 's3')).toBe(true);
    expect(bearerMatches('Bearer s4', 's3')).toBe(false);
    expect(bearerMatches('s3', 's3')).toBe(false);
    expect(bearerMatches(undefined, 's3')).toBe(false);
  });
  it('authedFetch adds the header only when a token is set', async () => {
    const seen: Array<string | null> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return new Response('{}');
    }) as typeof fetch;
    try {
      await authedFetch({})('http://x/');
      await authedFetch({ ONNI_AUTH_TOKEN: 's3' })('http://x/');
    } finally {
      globalThis.fetch = original;
    }
    expect(seen).toEqual([null, 'Bearer s3']);
  });
});

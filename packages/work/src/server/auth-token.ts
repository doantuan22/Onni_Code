import { createHash, timingSafeEqual } from 'node:crypto';

// Optional shared-secret gate for a hosted/remote cockpit. Unset = off (zero-config default).
export function configuredAuthToken(env: NodeJS.ProcessEnv): string | undefined {
  const token = env.ONNI_AUTH_TOKEN?.trim();
  return token ? token : undefined;
}

// Default fetch for the `onni task|runs|stop|automation` CLIs: adds the bearer when the cockpit is gated.
export function authedFetch(env: NodeJS.ProcessEnv = process.env): typeof fetch {
  return (input, init) => {
    const token = configuredAuthToken(env);
    if (!token) return fetch(input, init);
    const headers = new Headers(init?.headers);
    if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
}

// Hash both sides so timingSafeEqual sees equal lengths and length is not leaked.
export function bearerMatches(header: string | string[] | undefined, token: string): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? /^Bearer\s+(.+)$/i.exec(value.trim()) : null;
  if (!match) return false;
  const a = createHash('sha256').update(match[1]!.trim()).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

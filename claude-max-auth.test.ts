// claude-max-auth.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

let dir: string;
let credPath: string;
const origFetch = globalThis.fetch;

function writeCred(obj: any) {
  writeFileSync(credPath, JSON.stringify(obj), 'utf-8');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cmax-'));
  credPath = join(dir, '.credentials.json');
  process.env.CLAUDE_CREDENTIALS_PATH = credPath;
});

afterEach(() => {
  globalThis.fetch = origFetch;
  rmSync(dir, { recursive: true, force: true });
  delete process.env.CLAUDE_CREDENTIALS_PATH;
});

describe('claude-max-auth', () => {
  it('returns the stored token when not near expiry (no refresh)', async () => {
    const { getClaudeMaxToken } = await import('./claude-max-auth?t=1');
    writeCred({ claudeAiOauth: { accessToken: 'tok-A', refreshToken: 'ref-A', expiresAt: Date.now() + 60 * 60 * 1000 }, other: 'keep' });
    let called = false;
    globalThis.fetch = (async () => { called = true; return new Response('{}'); }) as any;
    const tok = await getClaudeMaxToken();
    expect(tok).toBe('tok-A');
    expect(called).toBe(false);
  });

  it('refreshes when near expiry, rotates refresh token, preserves other fields, ms expiry', async () => {
    const { getClaudeMaxToken } = await import('./claude-max-auth?t=2');
    writeCred({ claudeAiOauth: { accessToken: 'old', refreshToken: 'old-ref', expiresAt: Date.now() + 60 * 1000, subscriptionType: 'max' }, mcpOAuth: { x: 1 } });
    globalThis.fetch = (async (url: string, init: any) => {
      expect(url).toBe('https://console.anthropic.com/v1/oauth/token');
      const body = JSON.parse(init.body);
      expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: 'old-ref', client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e' });
      return new Response(JSON.stringify({ access_token: 'new', refresh_token: 'new-ref', expires_in: 3600 }), { status: 200 });
    }) as any;

    const before = Date.now();
    const tok = await getClaudeMaxToken();
    expect(tok).toBe('new');

    const saved = JSON.parse(readFileSync(credPath, 'utf-8'));
    expect(saved.claudeAiOauth.accessToken).toBe('new');
    expect(saved.claudeAiOauth.refreshToken).toBe('new-ref');            // rotated
    expect(saved.claudeAiOauth.subscriptionType).toBe('max');            // preserved
    expect(saved.mcpOAuth).toEqual({ x: 1 });                            // preserved
    expect(saved.claudeAiOauth.expiresAt).toBeGreaterThan(before + 3500 * 1000); // ms math
  });

  it('builds inference headers with bearer + betas and no x-api-key', async () => {
    const { getClaudeMaxAuthHeaders } = await import('./claude-max-auth?t=3');
    const headers = getClaudeMaxAuthHeaders('secret-token');
    expect(headers['authorization']).toBe('Bearer secret-token');
    expect(headers['anthropic-beta']).toContain('oauth-2025-04-20');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect('x-api-key' in headers).toBe(false);
  });

  it('throws a clear error when the credentials file is missing', async () => {
    const { getClaudeMaxToken } = await import('./claude-max-auth?t=4');
    // No writeCred() — the temp file does not exist.
    let called = false;
    globalThis.fetch = (async () => { called = true; return new Response('{}'); }) as any;
    await expect(getClaudeMaxToken()).rejects.toThrow(/credentials not found/i);
    expect(called).toBe(false); // never even attempted a refresh
  });

  it('throws and does NOT corrupt the file when refresh 200 is missing access_token', async () => {
    const { getClaudeMaxToken } = await import('./claude-max-auth?t=5');
    writeCred({ claudeAiOauth: { accessToken: 'orig', refreshToken: 'orig-ref', expiresAt: Date.now() + 60 * 1000 }, other: 'keep' });
    globalThis.fetch = (async () => {
      // Malformed 200: expires_in present but access_token missing.
      return new Response(JSON.stringify({ expires_in: 3600 }), { status: 200 });
    }) as any;

    await expect(getClaudeMaxToken()).rejects.toThrow(/malformed.*access_token/i);

    // Proves no silent corruption: on-disk token still the ORIGINAL, nothing overwritten.
    const saved = JSON.parse(readFileSync(credPath, 'utf-8'));
    expect(saved.claudeAiOauth.accessToken).toBe('orig');
    expect(saved.claudeAiOauth.refreshToken).toBe('orig-ref');
    expect(saved.other).toBe('keep');
  });

  it('throws when the refresh endpoint returns a non-2xx and leaves the file unchanged', async () => {
    const { getClaudeMaxToken } = await import('./claude-max-auth?t=6');
    const original = { claudeAiOauth: { accessToken: 'orig', refreshToken: 'orig-ref', expiresAt: Date.now() + 60 * 1000 }, other: 'keep' };
    writeCred(original);
    globalThis.fetch = (async () => {
      return new Response('bad request', { status: 400 });
    }) as any;

    await expect(getClaudeMaxToken()).rejects.toThrow(/Token refresh failed \(400\)/);

    const saved = JSON.parse(readFileSync(credPath, 'utf-8'));
    expect(saved).toEqual(original); // byte-for-byte identical, no partial write
  });

  it('getClaudeMaxCredentialInfo returns {} when missing, and fields when present', async () => {
    const { getClaudeMaxCredentialInfo } = await import('./claude-max-auth?t=7');

    // Missing file -> {}
    expect(getClaudeMaxCredentialInfo()).toEqual({});

    // Present -> exposes subscriptionType / expiresAt (never token values)
    const expiresAt = Date.now() + 60 * 60 * 1000;
    writeCred({ claudeAiOauth: { accessToken: 'tok', refreshToken: 'ref', expiresAt, subscriptionType: 'max', scopes: ['user:inference'] } });
    const info = getClaudeMaxCredentialInfo();
    expect(info.subscriptionType).toBe('max');
    expect(info.expiresAt).toBe(expiresAt);
    expect(info.scopes).toEqual(['user:inference']);
    expect('accessToken' in info).toBe(false); // no token leakage in info surface
  });
});

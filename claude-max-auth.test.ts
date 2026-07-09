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
});

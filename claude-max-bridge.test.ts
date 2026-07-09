// claude-max-bridge.test.ts
import { describe, it, expect, afterEach } from 'bun:test';

const origFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = origFetch; delete process.env.CLAUDE_CREDENTIALS_PATH; });

async function loadWithCreds(tag: string) {
  const { mkdtempSync, writeFileSync } = await import('fs');
  const { join } = await import('path');
  const { tmpdir } = await import('os');
  const dir = mkdtempSync(join(tmpdir(), 'brg-'));
  const credPath = join(dir, '.credentials.json');
  writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { accessToken: 'tok', refreshToken: 'r', expiresAt: Date.now() + 3600_000 } }));
  process.env.CLAUDE_CREDENTIALS_PATH = credPath;
  return await import(`./claude-max-bridge?t=${tag}`);
}

describe('handleClaudeMaxRequest', () => {
  it('rejects Haiku with a clear error and does not call upstream', async () => {
    const { handleClaudeMaxRequest } = await loadWithCreds('h');
    let called = false;
    globalThis.fetch = (async () => { called = true; return new Response('{}'); }) as any;
    const { response } = await handleClaudeMaxRequest({ model: 'claude-3-5-haiku-20241022', messages: [{ role: 'user', content: 'hi' }] }, 'id');
    expect(response.status).toBe(400);
    const body = await response.json() as any;
    expect(body.error.message).toContain('Haiku');
    expect(called).toBe(false);
  });

  it('sends bearer + identity + no x-api-key, returns converted sync response', async () => {
    const { handleClaudeMaxRequest } = await loadWithCreds('s');
    let seen: any = null;
    globalThis.fetch = (async (url: string, init: any) => {
      seen = { url, headers: init.headers, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'hi there' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 2 } }), { status: 200 });
    }) as any;

    const { response, usage } = await handleClaudeMaxRequest({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] }, 'id');
    expect(seen.url).toBe('https://api.anthropic.com/v1/messages');
    expect(seen.headers['authorization']).toBe('Bearer tok');
    expect('x-api-key' in seen.headers).toBe(false);
    expect(seen.body.system[0].text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    const body = await response.json() as any;
    expect(body.choices[0].message.content).toBe('hi there');
    expect(usage).toEqual({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
  });

  it('retries once on 401 after force-refresh', async () => {
    const { handleClaudeMaxRequest } = await loadWithCreds('r');
    let n = 0;
    globalThis.fetch = (async (url: string, init: any) => {
      if (url.includes('/oauth/token')) return new Response(JSON.stringify({ access_token: 'tok2', refresh_token: 'r2', expires_in: 3600 }), { status: 200 });
      n++;
      if (n === 1) return new Response('OAuth authentication is currently not supported.', { status: 401 });
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
    }) as any;
    const { response } = await handleClaudeMaxRequest({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] }, 'id');
    expect(response.status).toBe(200);
    expect(n).toBe(2);
  });
});

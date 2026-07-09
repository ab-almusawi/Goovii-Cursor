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

// Points CLAUDE_CREDENTIALS_PATH at a path that does NOT exist (no creds file written),
// so getClaudeMaxToken() throws and the bridge must surface a 502.
async function loadWithMissingCreds(tag: string) {
  const { mkdtempSync } = await import('fs');
  const { join } = await import('path');
  const { tmpdir } = await import('os');
  const dir = mkdtempSync(join(tmpdir(), 'brg-'));
  const credPath = join(dir, 'nope', '.credentials.json'); // parent dir absent -> existsSync false
  process.env.CLAUDE_CREDENTIALS_PATH = credPath;
  return await import(`./claude-max-bridge?t=${tag}`);
}

// Builds a 200 Response whose body is an Anthropic SSE ReadableStream.
function sseResponse(events: Array<{ type: string; data: any }>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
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

  it('returns 502 with a credential/login message when creds cannot be read', async () => {
    const { handleClaudeMaxRequest } = await loadWithMissingCreds('nc');
    let called = false;
    globalThis.fetch = (async () => { called = true; return new Response('{}'); }) as any;
    const { response } = await handleClaudeMaxRequest({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] }, 'id');
    expect(response.status).toBe(502);
    const body = await response.json() as any;
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message.length).toBeGreaterThan(0);
    expect(body.error.message.toLowerCase()).toMatch(/credential|login|claude/);
    expect(called).toBe(false); // never reached the upstream POST
  });

  it('returns 401 with a re-login message when refresh fails after a 401', async () => {
    const { handleClaudeMaxRequest } = await loadWithCreds('rf');
    globalThis.fetch = (async (url: string) => {
      if (url.includes('/oauth/token')) return new Response('bad refresh', { status: 400 });
      return new Response('OAuth authentication is currently not supported.', { status: 401 });
    }) as any;
    const { response } = await handleClaudeMaxRequest({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] }, 'id');
    expect(response.status).toBe(401);
    const body = await response.json() as any;
    expect(body.error.type).toBe('proxy_error');
    expect(body.error.message).toContain('claude'); // "run `claude` to re-login"
  });

  it('passes through a non-401 upstream error without attempting refresh', async () => {
    const { handleClaudeMaxRequest } = await loadWithCreds('e5');
    let refreshCalled = false;
    globalThis.fetch = (async (url: string) => {
      if (url.includes('/oauth/token')) { refreshCalled = true; return new Response('{}', { status: 200 }); }
      return new Response('upstream boom detail', { status: 500 });
    }) as any;
    const { response } = await handleClaudeMaxRequest({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] }, 'id');
    expect(response.status).toBe(500);
    const body = await response.json() as any;
    expect(body.error.type).toBe('proxy_error');
    expect(body.error.message).toContain('upstream boom detail');
    expect(refreshCalled).toBe(false); // refresh only fires on 401
  });

  it('returns an SSE stream with zeroed usage on the streaming path', async () => {
    const { handleClaudeMaxRequest } = await loadWithCreds('st');
    globalThis.fetch = (async () => sseResponse([
      { type: 'message_start', data: { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } } },
      { type: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { type: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } },
      { type: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { type: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } } },
      { type: 'message_stop', data: { type: 'message_stop' } },
    ])) as any;
    const { response, usage } = await handleClaudeMaxRequest({ model: 'claude-opus-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }, 'id');
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(usage).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  });
});

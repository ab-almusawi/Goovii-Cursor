# Claude-Max Upstream Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `--claude-max` mode so Cursor's OpenAI-compatible requests are served by Anthropic's `/v1/messages` using the user's Max-subscription OAuth token, with full Agent-mode tool calling + streaming.

**Architecture:** A new upstream path beside the existing GitHub-Copilot one. `proxy-router.ts` already runs `normalizeRequest` (Anthropic→OpenAI) on every request, so the new `openai-to-anthropic.ts` only ever sees OpenAI shape and converts it *back* to Anthropic Messages. A bridge (mirroring `responses-bridge.ts`) attaches the Claude Code identity + OAuth headers, POSTs to Anthropic, and converts the response (sync + streaming) back to OpenAI. Auth reads/refreshes the token from Claude Code's credential file.

**Tech Stack:** Bun + TypeScript. Tests via `bun test` (`bun:test`, `describe/it/expect`). No new dependencies — Node `fs`/`os`/`path`/`crypto` and global `fetch` only.

## Global Constraints

Copy these exact values verbatim wherever referenced. Every task's requirements implicitly include this section.

- **Inference endpoint:** `POST https://api.anthropic.com/v1/messages` (streaming via `stream: true`).
- **Inference headers (exact):**
  - `authorization: Bearer <accessToken>` — and **`x-api-key` MUST be absent**.
  - `anthropic-version: 2023-06-01`
  - `anthropic-beta: claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14`
  - `x-app: cli`
  - `user-agent: claude-cli/1.0.0 (external, copilot-for-cursor)`
  - `content-type: application/json`
- **Required identity string (byte-exact):** `You are Claude Code, Anthropic's official CLI for Claude.` — MUST be the **first** element of the `system` array.
- **Refresh endpoint:** `POST https://console.anthropic.com/v1/oauth/token`, JSON body `{"grant_type":"refresh_token","refresh_token":"<stored>","client_id":"9d1c250a-e61b-44d9-88ed-5944d1962f5e"}`. Response `{access_token, refresh_token, expires_in}`; `refresh_token` **rotates**; `expiresAt = Date.now() + expires_in * 1000` (unix ms). No `client_secret`, no PKCE.
- **Credential file:** `~/.claude/.credentials.json` → `claudeAiOauth.{accessToken,refreshToken,expiresAt}`; refresh preserves all other fields/keys; write atomically (temp + rename). Path overridable in tests via `CLAUDE_CREDENTIALS_PATH`.
- **Anthropic requires `max_tokens`** → inject default `4096` when the client omits it.
- **Haiku is unsupported** on the OAuth path (any model id containing `haiku`).
- **Naming:** kebab-case `.ts` files; one responsibility each; never log token values.

---

## File Structure

- Create `claude-max-mode.ts` — mode flag, static model catalog, `isClaudeModel`/`isHaikuModel`.
- Create `claude-max-auth.ts` — credential read, refresh, atomic write-back, dashboard metadata.
- Create `openai-to-anthropic.ts` — OpenAI Chat Completions → Anthropic Messages request (+ identity, tool-name map).
- Create `anthropic-to-openai.ts` — Anthropic → OpenAI (sync `Response` + streaming SSE `Response`).
- Create `claude-max-bridge.ts` — orchestrator (`handleClaudeMaxRequest`).
- Modify `proxy-router.ts` — route to the bridge in Claude-Max mode; serve the static model catalog.
- Modify `start.ts` — parse `--claude-max`; skip `copilot-api` spawn; banner.
- Modify `dashboard.html` — small "Claude-Max mode" indicator (optional, Task 9).
- Tests: `claude-max-mode.test.ts`, `claude-max-auth.test.ts`, `openai-to-anthropic.test.ts`, `anthropic-to-openai.test.ts`, `claude-max-bridge.test.ts`.

---

## Task 1: Mode flag, model catalog, and model detection

**Files:**
- Create: `claude-max-mode.ts`
- Test: `claude-max-mode.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `enableClaudeMaxMode(): void`
  - `isClaudeMaxMode(): boolean`
  - `isClaudeModel(model: string): boolean`
  - `isHaikuModel(model: string): boolean`
  - `CLAUDE_MAX_CATALOG: { id: string; display_name: string; supported: boolean }[]`

- [ ] **Step 1: Write the failing test**

```typescript
// claude-max-mode.test.ts
import { describe, it, expect } from 'bun:test';
import {
  enableClaudeMaxMode, isClaudeMaxMode, isClaudeModel, isHaikuModel, CLAUDE_MAX_CATALOG,
} from './claude-max-mode';

describe('claude-max-mode', () => {
  it('flag defaults off and flips on', () => {
    expect(isClaudeMaxMode()).toBe(false);
    enableClaudeMaxMode();
    expect(isClaudeMaxMode()).toBe(true);
  });

  it('detects claude vs non-claude models', () => {
    expect(isClaudeModel('claude-opus-4-6')).toBe(true);
    expect(isClaudeModel('Claude-Sonnet-4-6')).toBe(true);
    expect(isClaudeModel('gpt-5.4')).toBe(false);
  });

  it('detects haiku models (case-insensitive)', () => {
    expect(isHaikuModel('claude-haiku-4-5')).toBe(true);
    expect(isHaikuModel('claude-3-5-haiku-20241022')).toBe(true);
    expect(isHaikuModel('claude-opus-4-6')).toBe(false);
  });

  it('catalog lists sonnet/opus as supported and haiku as unsupported', () => {
    expect(CLAUDE_MAX_CATALOG.length).toBeGreaterThan(0);
    const haiku = CLAUDE_MAX_CATALOG.find(m => m.id.includes('haiku'));
    expect(haiku?.supported).toBe(false);
    const opus = CLAUDE_MAX_CATALOG.find(m => m.id.includes('opus'));
    expect(opus?.supported).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test claude-max-mode.test.ts`
Expected: FAIL — `Cannot find module './claude-max-mode'`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// claude-max-mode.ts
// Mode flag + static Claude catalog for the --claude-max upstream.
// Routing is pass-through: whatever Claude model id (minus the cus- prefix) Cursor
// sends is forwarded to Anthropic verbatim. This catalog is for dashboard/model-list
// display only and is safe to edit as Anthropic's lineup changes.

let claudeMaxEnabled = false;

export function enableClaudeMaxMode(): void {
    claudeMaxEnabled = true;
}

export function isClaudeMaxMode(): boolean {
    return claudeMaxEnabled;
}

export function isClaudeModel(model: string): boolean {
    return /claude/i.test(model);
}

export function isHaikuModel(model: string): boolean {
    return /haiku/i.test(model);
}

export interface CatalogEntry {
    id: string;          // Anthropic model id (sent verbatim after cus- strip)
    display_name: string;
    supported: boolean;  // false = OAuth path rejects it (Haiku)
}

// Known Anthropic API model ids. Sonnet/Opus work on the subscription OAuth path;
// Haiku is listed for discoverability but returns a clear error (see Task 6).
export const CLAUDE_MAX_CATALOG: CatalogEntry[] = [
    { id: 'claude-opus-4-6',            display_name: 'Claude Opus 4.6',   supported: true },
    { id: 'claude-sonnet-4-6',          display_name: 'Claude Sonnet 4.6', supported: true },
    { id: 'claude-opus-4-5',            display_name: 'Claude Opus 4.5',   supported: true },
    { id: 'claude-sonnet-4-5',          display_name: 'Claude Sonnet 4.5', supported: true },
    { id: 'claude-3-5-haiku-20241022',  display_name: 'Claude Haiku 3.5',  supported: false },
];
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test claude-max-mode.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add claude-max-mode.ts claude-max-mode.test.ts
git commit -m "feat: add claude-max mode flag, catalog, and model detection"
```

---

## Task 2: Credential read, refresh, and atomic write-back

**Files:**
- Create: `claude-max-auth.ts`
- Test: `claude-max-auth.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `getClaudeMaxToken(): Promise<string>` — returns a valid access token, refreshing if within 5-min buffer.
  - `forceRefreshClaudeMaxToken(): Promise<string>` — unconditional refresh (used by 401 retry).
  - `getClaudeMaxAuthHeaders(token: string): Record<string,string>` — the exact inference headers (no `x-api-key`).
  - `getClaudeMaxCredentialInfo(): { subscriptionType?: string; rateLimitTier?: string; expiresAt?: number; scopes?: string[] }`

- [ ] **Step 1: Write the failing test**

```typescript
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test claude-max-auth.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
// claude-max-auth.ts
// Reads the Max-subscription OAuth token from Claude Code's credential store and
// refreshes it non-interactively when near expiry. Never logs token values.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

const TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

const ANTHROPIC_BETA =
    'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14';

interface ClaudeAiOauth {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scopes?: string[];
    subscriptionType?: string;
    rateLimitTier?: string;
    [key: string]: unknown;
}
interface CredentialsFile {
    claudeAiOauth?: ClaudeAiOauth;
    [key: string]: unknown;
}

function credentialsPath(): string {
    return process.env.CLAUDE_CREDENTIALS_PATH || join(homedir(), '.claude', '.credentials.json');
}

function readCredentials(): CredentialsFile {
    const path = credentialsPath();
    if (!existsSync(path)) {
        throw new Error(`Claude Code credentials not found at ${path}. Run \`claude\` and /login with your Max subscription.`);
    }
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as CredentialsFile;
    if (!parsed.claudeAiOauth?.accessToken) {
        throw new Error('No claudeAiOauth.accessToken in credentials — log in to Claude Code with your Max subscription.');
    }
    return parsed;
}

function writeCredentialsAtomic(creds: CredentialsFile): void {
    const path = credentialsPath();
    const tmp = join(dirname(path), `.credentials.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(tmp, JSON.stringify(creds, null, 2), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, path);
}

async function refreshAccessToken(refreshToken: string): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
    const resp = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID }),
    });
    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Token refresh failed (${resp.status}). Run \`claude\` to re-login. Detail: ${text.slice(0, 200)}`);
    }
    return await resp.json() as any;
}

function persistRefreshed(creds: CredentialsFile, r: { access_token: string; refresh_token?: string; expires_in: number }): string {
    const o = creds.claudeAiOauth!;
    o.accessToken = r.access_token;
    if (r.refresh_token) o.refreshToken = r.refresh_token; // rotates
    o.expiresAt = Date.now() + r.expires_in * 1000;         // seconds -> ms
    writeCredentialsAtomic(creds);
    return o.accessToken;
}

export async function getClaudeMaxToken(): Promise<string> {
    const creds = readCredentials();
    const o = creds.claudeAiOauth!;
    if (typeof o.expiresAt === 'number' && o.expiresAt - Date.now() > REFRESH_BUFFER_MS) {
        return o.accessToken;
    }
    const r = await refreshAccessToken(o.refreshToken);
    return persistRefreshed(creds, r);
}

export async function forceRefreshClaudeMaxToken(): Promise<string> {
    const creds = readCredentials();
    const r = await refreshAccessToken(creds.claudeAiOauth!.refreshToken);
    return persistRefreshed(creds, r);
}

export function getClaudeMaxAuthHeaders(token: string): Record<string, string> {
    return {
        'authorization': `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': ANTHROPIC_BETA,
        'x-app': 'cli',
        'user-agent': 'claude-cli/1.0.0 (external, copilot-for-cursor)',
        'content-type': 'application/json',
    };
}

export function getClaudeMaxCredentialInfo(): { subscriptionType?: string; rateLimitTier?: string; expiresAt?: number; scopes?: string[] } {
    try {
        const o = readCredentials().claudeAiOauth!;
        return { subscriptionType: o.subscriptionType, rateLimitTier: o.rateLimitTier, expiresAt: o.expiresAt, scopes: o.scopes };
    } catch {
        return {};
    }
}
```

Note: the `?t=N` query suffix in the test import is a Bun trick to get a fresh module instance per test so module-level state does not leak between cases.

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test claude-max-auth.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add claude-max-auth.ts claude-max-auth.test.ts
git commit -m "feat: add claude-max OAuth token read + non-interactive refresh"
```

---

## Task 3: OpenAI → Anthropic request conversion (+ identity)

**Files:**
- Create: `openai-to-anthropic.ts`
- Test: `openai-to-anthropic.test.ts`

**Interfaces:**
- Consumes: nothing (input is already OpenAI shape — `normalizeRequest` ran upstream).
- Produces:
  - `CLAUDE_CODE_IDENTITY: string`
  - `openaiToAnthropicRequest(json: any): { req: any; toolNameMap: Map<string,string> }`

- [ ] **Step 1: Write the failing test**

```typescript
// openai-to-anthropic.test.ts
import { describe, it, expect } from 'bun:test';
import { openaiToAnthropicRequest, CLAUDE_CODE_IDENTITY } from './openai-to-anthropic';

describe('openaiToAnthropicRequest', () => {
  it('injects the byte-exact Claude Code identity as the first system block', () => {
    const { req } = openaiToAnthropicRequest({
      model: 'claude-opus-4-6',
      messages: [{ role: 'system', content: 'Be terse.' }, { role: 'user', content: 'hi' }],
    });
    expect(CLAUDE_CODE_IDENTITY).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect(Array.isArray(req.system)).toBe(true);
    expect(req.system[0]).toEqual({ type: 'text', text: CLAUDE_CODE_IDENTITY });
    expect(req.system[1]).toEqual({ type: 'text', text: 'Be terse.' });
  });

  it('injects default max_tokens 4096 when omitted', () => {
    const { req } = openaiToAnthropicRequest({ model: 'claude-opus-4-6', messages: [{ role: 'user', content: 'hi' }] });
    expect(req.max_tokens).toBe(4096);
  });

  it('merges consecutive same-role messages', () => {
    const { req } = openaiToAnthropicRequest({
      model: 'm', messages: [
        { role: 'user', content: 'a' },
        { role: 'user', content: 'b' },
      ],
    });
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0].role).toBe('user');
    expect(req.messages[0].content).toEqual([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]);
  });

  it('converts assistant tool_calls to tool_use and batches tool results into the following user turn', () => {
    const { req } = openaiToAnthropicRequest({
      model: 'm', messages: [
        { role: 'user', content: 'search' },
        { role: 'assistant', content: 'ok', tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'grep', arguments: '{"q":"x"}' } },
          { id: 'call_2', type: 'function', function: { name: 'glob', arguments: '{"p":"*"}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_1', content: 'r1' },
        { role: 'tool', tool_call_id: 'call_2', content: 'r2' },
      ],
    });
    const assistant = req.messages[1];
    expect(assistant.role).toBe('assistant');
    expect(assistant.content[0]).toEqual({ type: 'text', text: 'ok' });
    expect(assistant.content[1]).toEqual({ type: 'tool_use', id: 'call_1', name: 'grep', input: { q: 'x' } });
    const user = req.messages[2];
    expect(user.role).toBe('user');
    expect(user.content).toEqual([
      { type: 'tool_result', tool_use_id: 'call_1', content: 'r1' },
      { type: 'tool_result', tool_use_id: 'call_2', content: 'r2' },
    ]);
  });

  it('maps tools and tool_choice', () => {
    const { req } = openaiToAnthropicRequest({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'required',
    });
    expect(req.tools[0]).toEqual({ name: 'read', description: 'read file', input_schema: { type: 'object', properties: {} } });
    expect(req.tool_choice).toEqual({ type: 'any' });
  });

  it('maps stop and passes temperature/top_p; sets stream', () => {
    const { req } = openaiToAnthropicRequest({
      model: 'm', stream: true, temperature: 0.3, top_p: 0.9, stop: ['STOP'],
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(req.stream).toBe(true);
    expect(req.temperature).toBe(0.3);
    expect(req.top_p).toBe(0.9);
    expect(req.stop_sequences).toEqual(['STOP']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test openai-to-anthropic.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
// openai-to-anthropic.ts
// Converts an OpenAI Chat Completions request (already normalized to OpenAI shape by
// proxy-router's normalizeRequest) into an Anthropic Messages request, injecting the
// required Claude Code identity as the first system block.

export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

const DEFAULT_MAX_TOKENS = 4096;

function sanitizeName(name: string): string {
    return (name || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'tool';
}

function sanitizeId(id: string): string {
    return (id || 'id').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function safeParseJson(s: any): any {
    if (typeof s !== 'string') return s ?? {};
    try { return JSON.parse(s); } catch { return {}; }
}

function extractText(content: any): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('');
    }
    return '';
}

function toContentString(content: any): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map((p: any) => {
            if (p?.type === 'text') return p.text;
            if (p?.type === 'image_url' || p?.type === 'image') return '[Image Omitted]';
            return typeof p === 'string' ? p : JSON.stringify(p);
        }).join('\n');
    }
    return String(content ?? '');
}

function parseDataUri(url: string): any | null {
    const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
    if (!m) return null;
    return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
}

function toUserBlocks(content: any): any[] {
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    if (!Array.isArray(content)) return [{ type: 'text', text: String(content ?? '') }];
    const blocks: any[] = [];
    for (const p of content) {
        if (p?.type === 'text') { if (p.text) blocks.push({ type: 'text', text: p.text }); }
        else if (p?.type === 'image_url') {
            const url = p.image_url?.url || '';
            const img = url.startsWith('data:') ? parseDataUri(url) : { type: 'image', source: { type: 'url', url } };
            if (img) blocks.push(img);
        }
    }
    return blocks;
}

function mergeOrPush(messages: any[], msg: { role: string; content: any[] }): void {
    const last = messages[messages.length - 1];
    if (last && last.role === msg.role) last.content.push(...msg.content);
    else messages.push(msg);
}

export function openaiToAnthropicRequest(json: any): { req: any; toolNameMap: Map<string, string> } {
    const toolNameMap = new Map<string, string>(); // sanitized -> original
    const msgs = Array.isArray(json.messages) ? json.messages : [];

    // 1. System → identity block first, then user system content.
    const userSystem = msgs.filter((m: any) => m.role === 'system')
        .map((m: any) => extractText(m.content)).filter(Boolean).join('\n\n');
    const system: any[] = [{ type: 'text', text: CLAUDE_CODE_IDENTITY }];
    if (userSystem) system.push({ type: 'text', text: userSystem });

    // 2. Messages.
    const anthropicMessages: any[] = [];
    for (const m of msgs) {
        if (m.role === 'system') continue;

        if (m.role === 'tool') {
            const block = { type: 'tool_result', tool_use_id: sanitizeId(m.tool_call_id), content: toContentString(m.content) };
            const last = anthropicMessages[anthropicMessages.length - 1];
            if (last && last.role === 'user') last.content.push(block);
            else anthropicMessages.push({ role: 'user', content: [block] });
            continue;
        }

        if (m.role === 'assistant') {
            const content: any[] = [];
            const text = extractText(m.content);
            if (text) content.push({ type: 'text', text });
            for (const tc of (m.tool_calls || [])) {
                const orig = tc.function?.name || 'tool';
                const name = sanitizeName(orig);
                if (name !== orig) toolNameMap.set(name, orig);
                content.push({ type: 'tool_use', id: sanitizeId(tc.id), name, input: safeParseJson(tc.function?.arguments) });
            }
            if (content.length === 0) continue; // avoid empty assistant turn
            mergeOrPush(anthropicMessages, { role: 'assistant', content });
            continue;
        }

        // user
        const blocks = toUserBlocks(m.content);
        if (blocks.length === 0) continue;
        mergeOrPush(anthropicMessages, { role: 'user', content: blocks });
    }

    // 3. Anthropic requires the first message to be role:user.
    if (anthropicMessages.length === 0 || anthropicMessages[0].role !== 'user') {
        anthropicMessages.unshift({ role: 'user', content: [{ type: 'text', text: '(context)' }] });
    }

    // 4. Assemble request.
    const req: any = {
        model: json.model,
        max_tokens: typeof json.max_tokens === 'number' ? json.max_tokens : DEFAULT_MAX_TOKENS,
        system,
        messages: anthropicMessages,
    };
    if (json.stream) req.stream = true;
    if (json.temperature !== undefined) req.temperature = json.temperature;
    if (json.top_p !== undefined) req.top_p = json.top_p;
    if (json.stop !== undefined) req.stop_sequences = Array.isArray(json.stop) ? json.stop : [json.stop];

    if (Array.isArray(json.tools) && json.tools.length > 0) {
        req.tools = json.tools.filter((t: any) => t.type === 'function' && t.function).map((t: any) => {
            const orig = t.function.name;
            const name = sanitizeName(orig);
            if (name !== orig) toolNameMap.set(name, orig);
            return { name, description: t.function.description, input_schema: t.function.parameters || { type: 'object', properties: {} } };
        });
    }

    if (json.tool_choice !== undefined) {
        const tc = json.tool_choice;
        if (tc === 'auto') req.tool_choice = { type: 'auto' };
        else if (tc === 'none') req.tool_choice = { type: 'none' };
        else if (tc === 'required' || tc === 'any') req.tool_choice = { type: 'any' };
        else if (tc && tc.type === 'function' && tc.function) req.tool_choice = { type: 'tool', name: sanitizeName(tc.function.name) };
        if (req.tool_choice && json.parallel_tool_calls === false) req.tool_choice.disable_parallel_tool_use = true;
    }

    return { req, toolNameMap };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test openai-to-anthropic.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add openai-to-anthropic.ts openai-to-anthropic.test.ts
git commit -m "feat: add OpenAI->Anthropic request conversion with Claude Code identity"
```

---

## Task 4: Anthropic → OpenAI sync response conversion

**Files:**
- Create: `anthropic-to-openai.ts`
- Test: `anthropic-to-openai.test.ts`

**Interfaces:**
- Consumes: `toolNameMap` from Task 3 (optional).
- Produces:
  - `anthropicSyncToOpenAI(data: any, model: string, chatId: string, corsHeaders: any, toolNameMap?: Map<string,string>): Response`
  - `mapStopReason(stop: string | null): string`

- [ ] **Step 1: Write the failing test**

```typescript
// anthropic-to-openai.test.ts (sync portion — streaming added in Task 5)
import { describe, it, expect } from 'bun:test';
import { anthropicSyncToOpenAI, mapStopReason } from './anthropic-to-openai';

const CORS = { 'Access-Control-Allow-Origin': '*' };

describe('anthropicSyncToOpenAI', () => {
  it('maps text + usage + finish_reason', async () => {
    const data = { content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 3 } };
    const resp = anthropicSyncToOpenAI(data, 'claude-opus-4-6', 'chatcmpl-1', CORS);
    const body = await resp.json() as any;
    expect(body.object).toBe('chat.completion');
    expect(body.choices[0].message.content).toBe('hello');
    expect(body.choices[0].finish_reason).toBe('stop');
    expect(body.usage).toEqual({ prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 });
  });

  it('maps tool_use blocks to tool_calls with finish_reason tool_calls', async () => {
    const data = { content: [
      { type: 'text', text: 'let me look' },
      { type: 'tool_use', id: 'toolu_1', name: 'grep', input: { q: 'x' } },
    ], stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 8 } };
    const resp = anthropicSyncToOpenAI(data, 'm', 'id', CORS);
    const body = await resp.json() as any;
    expect(body.choices[0].message.content).toBe('let me look');
    expect(body.choices[0].message.tool_calls[0]).toEqual({
      id: 'toolu_1', type: 'function', function: { name: 'grep', arguments: '{"q":"x"}' },
    });
    expect(body.choices[0].finish_reason).toBe('tool_calls');
  });

  it('restores original tool name via map', async () => {
    const data = { content: [{ type: 'tool_use', id: 't', name: 'my_tool', input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } };
    const map = new Map([['my_tool', 'my.tool']]);
    const resp = anthropicSyncToOpenAI(data, 'm', 'id', CORS, map);
    const body = await resp.json() as any;
    expect(body.choices[0].message.tool_calls[0].function.name).toBe('my.tool');
  });

  it('mapStopReason', () => {
    expect(mapStopReason('end_turn')).toBe('stop');
    expect(mapStopReason('max_tokens')).toBe('length');
    expect(mapStopReason('tool_use')).toBe('tool_calls');
    expect(mapStopReason('stop_sequence')).toBe('stop');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test anthropic-to-openai.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
// anthropic-to-openai.ts
// Converts Anthropic Messages responses back to OpenAI Chat Completions (sync here;
// streaming SSE added in Task 5).

export function mapStopReason(stop: string | null): string {
    switch (stop) {
        case 'end_turn':
        case 'stop_sequence': return 'stop';
        case 'max_tokens': return 'length';
        case 'tool_use': return 'tool_calls';
        default: return 'stop';
    }
}

function restore(name: string, map?: Map<string, string>): string {
    return map?.get(name) ?? name;
}

export function anthropicSyncToOpenAI(data: any, model: string, chatId: string, corsHeaders: any, toolNameMap?: Map<string, string>): Response {
    let text = '';
    const toolCalls: any[] = [];
    for (const block of (data.content || [])) {
        if (block.type === 'text') text += block.text;
        else if (block.type === 'tool_use') {
            toolCalls.push({
                id: block.id,
                type: 'function',
                function: { name: restore(block.name, toolNameMap), arguments: JSON.stringify(block.input ?? {}) },
            });
        }
    }

    const message: any = { role: 'assistant', content: text || null };
    if (toolCalls.length > 0) message.tool_calls = toolCalls;

    const result = {
        id: chatId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, finish_reason: toolCalls.length > 0 ? 'tool_calls' : mapStopReason(data.stop_reason) }],
        usage: data.usage ? {
            prompt_tokens: data.usage.input_tokens || 0,
            completion_tokens: data.usage.output_tokens || 0,
            total_tokens: (data.usage.input_tokens || 0) + (data.usage.output_tokens || 0),
        } : undefined,
    };

    return new Response(JSON.stringify(result), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test anthropic-to-openai.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add anthropic-to-openai.ts anthropic-to-openai.test.ts
git commit -m "feat: add Anthropic->OpenAI sync response conversion"
```

---

## Task 5: Anthropic → OpenAI streaming SSE conversion

**Files:**
- Modify: `anthropic-to-openai.ts` (add streaming export)
- Test: `anthropic-to-openai.test.ts` (add streaming cases)

**Interfaces:**
- Produces:
  - `anthropicStreamToOpenAI(response: Response, model: string, chatId: string, corsHeaders: any, toolNameMap?: Map<string,string>): Response`

- [ ] **Step 1: Write the failing test (append to `anthropic-to-openai.test.ts`)**

```typescript
import { anthropicStreamToOpenAI } from './anthropic-to-openai';

function sse(events: any[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
      c.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

async function collect(resp: Response): Promise<any[]> {
  const text = await resp.text();
  return text.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6).trim())
    .filter(s => s && s !== '[DONE]').map(s => JSON.parse(s));
}

describe('anthropicStreamToOpenAI', () => {
  it('streams text deltas then finish + [DONE]', async () => {
    const upstream = sse([
      { type: 'message_start', message: { usage: { input_tokens: 7, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]);
    const raw = await anthropicStreamToOpenAI(upstream, 'm', 'id', CORS).text();
    expect(raw).toContain('data: [DONE]');
    const chunks = await collect(new Response(raw));
    expect(chunks[0].choices[0].delta.role).toBe('assistant');
    const textOut = chunks.map(c => c.choices[0]?.delta?.content || '').join('');
    expect(textOut).toBe('Hello');
    const finish = chunks.find(c => c.choices[0]?.finish_reason);
    expect(finish.choices[0].finish_reason).toBe('stop');
  });

  it('streams a tool call: id+name once, then argument fragments', async () => {
    const upstream = sse([
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_9', name: 'grep' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"x"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]);
    const chunks = await collect(anthropicStreamToOpenAI(upstream, 'm', 'id', CORS));
    const open = chunks.find(c => c.choices[0]?.delta?.tool_calls?.[0]?.id);
    expect(open.choices[0].delta.tool_calls[0]).toMatchObject({ index: 0, id: 'toolu_9', function: { name: 'grep', arguments: '' } });
    const args = chunks.flatMap(c => c.choices[0]?.delta?.tool_calls?.map((t: any) => t.function?.arguments).filter(Boolean) || []).join('');
    expect(args).toBe('{"q":"x"}');
    const finish = chunks.find(c => c.choices[0]?.finish_reason);
    expect(finish.choices[0].finish_reason).toBe('tool_calls');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test anthropic-to-openai.test.ts`
Expected: FAIL — `anthropicStreamToOpenAI is not a function`.

- [ ] **Step 3: Write minimal implementation (append to `anthropic-to-openai.ts`)**

```typescript
export function anthropicStreamToOpenAI(response: Response, model: string, chatId: string, corsHeaders: any, toolNameMap?: Map<string, string>): Response {
    if (!response.body) {
        return new Response(JSON.stringify({ error: 'No response body' }), { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = '';
    let sentRole = false;
    let toolCounter = 0;      // OpenAI tool_calls index
    let activeToolIndex = -1; // index of the currently open tool_use block
    let finishReason = 'stop';
    let promptTokens = 0;
    let completionTokens = 0;

    const chunk = (delta: any, finish: string | null = null): string => {
        const c = { id: chatId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finish }] };
        return `data: ${JSON.stringify(c)}\n\n`;
    };
    const withRole = (delta: any) => { if (!sentRole) { delta.role = 'assistant'; sentRole = true; } return delta; };

    function handle(event: any, controller: ReadableStreamDefaultController) {
        switch (event.type) {
            case 'message_start':
                promptTokens = event.message?.usage?.input_tokens || 0;
                break;
            case 'content_block_start':
                if (event.content_block?.type === 'tool_use') {
                    activeToolIndex = toolCounter++;
                    controller.enqueue(encoder.encode(chunk(withRole({
                        tool_calls: [{ index: activeToolIndex, id: event.content_block.id, type: 'function', function: { name: restore(event.content_block.name, toolNameMap), arguments: '' } }],
                    }))));
                }
                break;
            case 'content_block_delta':
                if (event.delta?.type === 'text_delta') {
                    controller.enqueue(encoder.encode(chunk(withRole({ content: event.delta.text }))));
                } else if (event.delta?.type === 'input_json_delta' && activeToolIndex >= 0) {
                    controller.enqueue(encoder.encode(chunk({ tool_calls: [{ index: activeToolIndex, function: { arguments: event.delta.partial_json } }] })));
                }
                break;
            case 'content_block_stop':
                activeToolIndex = -1;
                break;
            case 'message_delta':
                if (event.delta?.stop_reason) finishReason = mapStopReason(event.delta.stop_reason);
                if (event.usage?.output_tokens) completionTokens = event.usage.output_tokens;
                break;
            case 'error':
                controller.enqueue(encoder.encode(chunk({ content: `\n[upstream error: ${event.error?.message || 'unknown'}]` }, 'stop')));
                break;
        }
    }

    function processLines(lines: string[], controller: ReadableStreamDefaultController) {
        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const s = line.slice(6).trim();
            if (!s || s === '[DONE]') continue;
            let event: any;
            try { event = JSON.parse(s); } catch { continue; }
            handle(event, controller);
        }
    }

    const stream = new ReadableStream({
        async start(controller) {
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        if (buffer.trim()) processLines(buffer.split('\n'), controller);
                        controller.enqueue(encoder.encode(chunk({}, finishReason)));
                        const usageChunk = { id: chatId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } };
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(usageChunk)}\n\n`));
                        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                        controller.close();
                        return;
                    }
                    buffer += decoder.decode(value, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop() || '';
                    processLines(lines, controller);
                }
            } catch (err: any) {
                console.error('❌ Anthropic stream conversion error:', err?.message || err);
                try {
                    controller.enqueue(encoder.encode(chunk({ content: '\n[stream error]' }, 'stop')));
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                    controller.close();
                } catch {}
            }
        },
    });

    return new Response(stream, { status: 200, headers: { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test anthropic-to-openai.test.ts`
Expected: PASS (6 tests total).

- [ ] **Step 5: Commit**

```bash
git add anthropic-to-openai.ts anthropic-to-openai.test.ts
git commit -m "feat: add Anthropic->OpenAI streaming SSE conversion"
```

---

## Task 6: Claude-Max bridge (orchestrator)

**Files:**
- Create: `claude-max-bridge.ts`
- Test: `claude-max-bridge.test.ts`

**Interfaces:**
- Consumes: `getClaudeMaxToken`, `forceRefreshClaudeMaxToken`, `getClaudeMaxAuthHeaders` (Task 2); `openaiToAnthropicRequest` (Task 3); `anthropicSyncToOpenAI`, `anthropicStreamToOpenAI` (Tasks 4-5); `isHaikuModel` (Task 1).
- Produces:
  - `interface BridgeResult { response: Response; usage: { promptTokens: number; completionTokens: number; totalTokens: number } }`
  - `handleClaudeMaxRequest(json: any, chatId: string): Promise<BridgeResult>`

- [ ] **Step 1: Write the failing test**

```typescript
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test claude-max-bridge.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Write minimal implementation**

```typescript
// claude-max-bridge.ts
// Orchestrates a Claude-Max request: build the Anthropic body, attach the Max token +
// Claude Code headers, POST to Anthropic, convert the response back to OpenAI.
import { getClaudeMaxToken, forceRefreshClaudeMaxToken, getClaudeMaxAuthHeaders } from './claude-max-auth';
import { openaiToAnthropicRequest } from './openai-to-anthropic';
import { anthropicSyncToOpenAI, anthropicStreamToOpenAI } from './anthropic-to-openai';
import { isHaikuModel } from './claude-max-mode';

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const CORS = { 'Access-Control-Allow-Origin': '*' };

export interface BridgeResult {
    response: Response;
    usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

function errorResponse(message: string, status: number): BridgeResult {
    return {
        response: new Response(JSON.stringify({ error: { message, type: 'proxy_error' } }), { status, headers: { ...CORS, 'Content-Type': 'application/json' } }),
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
}

export async function handleClaudeMaxRequest(json: any, chatId: string): Promise<BridgeResult> {
    if (isHaikuModel(json.model || '')) {
        return errorResponse('Haiku is not available through the Claude Max/OAuth path — Anthropic restricts subscription tokens to Sonnet and Opus. Use a Sonnet or Opus model.', 400);
    }

    const { req, toolNameMap } = openaiToAnthropicRequest(json);
    const body = JSON.stringify(req);

    let token: string;
    try { token = await getClaudeMaxToken(); }
    catch (e: any) { return errorResponse(e?.message || 'Failed to read Max credentials.', 502); }

    const doFetch = (tok: string) => fetch(ANTHROPIC_URL, { method: 'POST', headers: getClaudeMaxAuthHeaders(tok), body });

    let response = await doFetch(token);

    // One-shot refresh + retry on 401.
    if (response.status === 401) {
        try {
            const fresh = await forceRefreshClaudeMaxToken();
            response = await doFetch(fresh);
        } catch (e: any) {
            return errorResponse(`Auth failed and refresh failed (run \`claude\` to re-login): ${e?.message || e}`, 401);
        }
    }

    if (!response.ok) {
        const text = await response.text();
        return errorResponse(`Anthropic upstream error (${response.status}): ${text.slice(0, 400)}`, response.status);
    }

    if (json.stream && response.body) {
        return {
            response: anthropicStreamToOpenAI(response, json.model, chatId, CORS, toolNameMap),
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, // streamed usage is embedded in the SSE
        };
    }

    const data = await response.json() as any;
    const usage = {
        promptTokens: data.usage?.input_tokens || 0,
        completionTokens: data.usage?.output_tokens || 0,
        totalTokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0),
    };
    return { response: anthropicSyncToOpenAI(data, json.model, chatId, CORS, toolNameMap), usage };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test claude-max-bridge.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add claude-max-bridge.ts claude-max-bridge.test.ts
git commit -m "feat: add claude-max bridge orchestrator with 401 refresh retry"
```

---

## Task 7: Wire the bridge into `proxy-router.ts`

**Files:**
- Modify: `proxy-router.ts` (imports near top; chat pipeline ~L302-361; models route ~L429-447)

**Interfaces:**
- Consumes: `isClaudeMaxMode`, `isClaudeModel`, `CLAUDE_MAX_CATALOG` (Task 1); `handleClaudeMaxRequest` (Task 6).
- Produces: routing behavior (no new exports).

- [ ] **Step 1: Add imports**

At the top of `proxy-router.ts`, alongside the existing imports, add:

```typescript
import { isClaudeMaxMode, isClaudeModel, CLAUDE_MAX_CATALOG } from './claude-max-mode';
import { handleClaudeMaxRequest } from './claude-max-bridge';
```

- [ ] **Step 2: Route chat requests to the bridge in Claude-Max mode**

In the `POST .../chat/completions` handler, insert this block **immediately after** the line `const isClaude = targetModel.toLowerCase().includes('claude');` (currently ~L318) and **before** `normalizeRequest(json, isClaude);`:

```typescript
        if (isClaudeMaxMode()) {
            if (!isClaudeModel(targetModel)) {
                return new Response(
                    JSON.stringify({ error: { message: `Only Claude models are available in Claude-Max mode. Use a cus-claude-* model. Got: ${targetModel}`, type: 'proxy_error' } }),
                    { status: 400, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
                );
            }
            normalizeRequest(json, true); // guarantee OpenAI shape before converting back to Anthropic
            logTransformedRequest(json);
            const chatId = `chatcmpl-cmax-${++responseCounter}`;
            try {
                const bridgeResult = await handleClaudeMaxRequest(json, chatId);
                addRequestLog({
                    id: getNextRequestId(), timestamp: startTime, model: targetModel,
                    promptTokens: bridgeResult.usage.promptTokens,
                    completionTokens: bridgeResult.usage.completionTokens,
                    totalTokens: bridgeResult.usage.totalTokens,
                    status: bridgeResult.response.status, duration: Date.now() - startTime, stream: !!json.stream,
                });
                return bridgeResult.response;
            } catch (e: any) {
                console.error(`❌ Claude-Max bridge failed for ${targetModel}:`, e?.message || e);
                return new Response(
                    JSON.stringify({ error: { message: `Claude-Max bridge failed: ${e?.message || 'Unknown error'}`, type: 'proxy_error' } }),
                    { status: 502, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
                );
            }
        }
```

(`responseCounter`, `startTime`, `addRequestLog`, `getNextRequestId`, `logTransformedRequest`, `normalizeRequest` are all already in scope in this handler.)

- [ ] **Step 3: Serve the static catalog for `/models` in Claude-Max mode**

In the `GET .../models` handler (currently ~L429), insert at the very top of the block, before it fetches upstream:

```typescript
        if (isClaudeMaxMode()) {
            const data = { object: 'list', data: CLAUDE_MAX_CATALOG.map(m => ({ id: PREFIX + m.id, object: 'model', display_name: PREFIX + m.display_name, owned_by: 'anthropic' })) };
            return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
        }
```

- [ ] **Step 4: Manual verification (integration point)**

Run: `bun build proxy-router.ts --outdir /tmp/cmax-check --target node`
Expected: builds with no type errors. (Unit coverage of the routed behavior is in Task 6; end-to-end is the Task 9 smoke.)

- [ ] **Step 5: Commit**

```bash
git add proxy-router.ts
git commit -m "feat: route chat + model list to claude-max bridge when in --claude-max mode"
```

---

## Task 8: Wire `--claude-max` into `start.ts`

**Files:**
- Modify: `start.ts` (flag parse ~L14-17; `main()` intro ~L52-53)

**Interfaces:**
- Consumes: `enableClaudeMaxMode`, `isClaudeMaxMode` (Task 1).
- Produces: launcher behavior (skip copilot-api).

- [ ] **Step 1: Parse the flag**

Add the import at the top of `start.ts`:

```typescript
import { enableClaudeMaxMode, isClaudeMaxMode } from './claude-max-mode';
```

In the CLI-flag parse block (after the existing `if (args.includes('--max'))`), add:

```typescript
if (args.includes('--claude-max')) {
    enableClaudeMaxMode();
}
```

- [ ] **Step 2: Skip copilot-api when in Claude-Max mode**

Insert this block immediately after the opening `console.log(...Starting Copilot Proxy Stack...)` line in `main()`, so the entire copilot-api startup path below is bypassed via early return:

```typescript
    if (isClaudeMaxMode()) {
        console.log(`${CYAN}🧠 Claude-Max mode — routing Claude models to your Anthropic Max subscription (copilot-api NOT started).${RESET}`);
        console.log(`${YELLOW}   Requests use your Claude Code OAuth token and share your Max rate-limit pool.${RESET}`);
        console.log(`${YELLOW}⏳ Starting proxy-router on port ${PROXY_PORT}...${RESET}`);
        await import('./proxy-router');
        console.log(`\n${CYAN}🎉 Proxy running!${RESET}`);
        console.log(`${CYAN}   proxy-router:  http://localhost:${PROXY_PORT}${RESET}`);
        console.log(`${CYAN}   dashboard:     http://localhost:${PROXY_PORT}/${RESET}`);
        console.log(`${CYAN}   Cursor config: http://localhost:${PROXY_PORT}/v1${RESET}`);
        process.on('SIGINT', async () => { try { await stopTunnel(); } catch {} process.exit(0); });
        process.on('SIGTERM', async () => { try { await stopTunnel(); } catch {} process.exit(0); });
        return;
    }
```

- [ ] **Step 3: Manual verification**

Run: `bun run start.ts --claude-max`
Expected: prints the Claude-Max banner, does NOT spawn `[copilot-api]`, starts proxy on 4142, dashboard reachable at `http://localhost:4142`. Stop with Ctrl-C.

- [ ] **Step 4: Commit**

```bash
git add start.ts
git commit -m "feat: add --claude-max launcher mode (skips copilot-api)"
```

---

## Task 9: Dashboard indicator + end-to-end smoke (optional polish)

**Files:**
- Modify: `dashboard.html` (endpoint tab header area)
- Manual: end-to-end Cursor test

- [ ] **Step 1: Add a mode indicator (optional, cosmetic)**

In `dashboard.html`, add a `<div id="mode-banner" class="muted"></div>` near where the endpoint URL is shown in the Endpoint tab, and inside `fetchModels()` after models load:

```javascript
const isClaudeMax = (models || []).some(m => (m.owned_by === 'anthropic'));
const banner = document.getElementById('mode-banner');
if (banner) banner.textContent = isClaudeMax ? '🧠 Claude-Max mode (Anthropic Max subscription)' : '';
```

- [ ] **Step 2: End-to-end smoke test (manual, uses the real Max token)**

1. `bun run start.ts --claude-max`
2. Start a tunnel (dashboard Tunnel tab, or `cloudflared tunnel --url http://localhost:4142`).
3. In Cursor: Settings → Models → OpenAI Compatible → Base URL `https://<tunnel>/v1`, API key `dummy`, model name `cus-claude-opus-4-6`.
4. Send a chat message → expect a streamed Claude reply.
5. Switch to Agent mode, ask it to read/edit a file → expect tool calls to execute.
6. Confirm the dashboard Usage tab logs the requests.

Expected: chat + agent tool calls work; `cus-claude-3-5-haiku-*` returns the clear "not available" error.

- [ ] **Step 3: Run the full test suite**

Run: `bun test`
Expected: all suites pass (existing `anthropic-transforms.test.ts` + the five new suites).

- [ ] **Step 4: Commit**

```bash
git add dashboard.html
git commit -m "feat: show Claude-Max mode indicator on dashboard"
```

---

## Self-Review notes

- **Spec coverage:** §5.1→T2, §5.2→T3, §5.3→T4/T5, §5.4→T6, §6→T7/T8, §8/§8.1→T7 (Haiku + non-Claude errors; no embeddings endpoint), §9→T6/T7, §10→tests in T1–T6 + T9 smoke, §3 headers/identity/refresh→T2/T3, model catalog (§6)→T1/T7.
- **Streaming usage:** mirrors the existing `responses-bridge` (DB logs 0 for streams; usage is embedded in the SSE for Cursor). Documented tradeoff, consistent with the current codebase.
- **Type consistency:** `BridgeResult` shape matches `responses-bridge.ts`; `handleClaudeMaxRequest(json, chatId)` used identically in T6 and T7; `toolNameMap` (sanitized→original) produced in T3, consumed in T4/T5/T6; `mapStopReason`/`restore` shared within `anthropic-to-openai.ts`.
- **max_tokens:** uses client value or 4096; if Anthropic rejects an over-large value the error surfaces via T6's non-ok path (acceptable; note for future capping).

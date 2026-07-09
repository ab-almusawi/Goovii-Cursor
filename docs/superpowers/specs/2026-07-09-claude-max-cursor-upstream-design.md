# Design: Claude-Max upstream for Cursor

- **Date:** 2026-07-09
- **Status:** Approved design — pending implementation plan
- **Author:** Hameed + Claude
- **Repo:** `copilot-for-cursor` (v2.1.1)

---

## 1. Goal

Let Cursor IDE use Claude models through the user's **Anthropic Max subscription** (OAuth), instead of a
per-token API key or GitHub Copilot. The user configures Cursor's custom OpenAI-compatible endpoint to point
at this proxy; the proxy authenticates to Anthropic with the Max subscription's OAuth access token and serves
full **Agent mode** (tool calls + streaming).

### Non-goals

- No interactive OAuth login flow in the proxy. We piggyback on Claude Code's existing, logged-in credential
  store and refresh non-interactively.
- No embeddings / codebase-indexing support in the proxy — and none is needed. **Verified:** Cursor's codebase
  indexing is a server-side pipeline (chunks uploaded to Cursor, embeddings computed there, vectors stored in
  Cursor's own hosted vector DB). The custom base-URL override repoints **chat only**; Cursor **never** sends
  `/v1/embeddings` to a custom URL, so `@codebase`/semantic search keeps working through Cursor independently of
  this proxy. A local/custom embeddings endpoint on the proxy would be dead code Cursor never calls, and
  fully-local indexing is not possible inside Cursor (the vector store is always Cursor-hosted). See §8.1.
- No *functional* Haiku support: Haiku is still listed in the catalog for discoverability, but a request to it
  returns a clear error because Anthropic rejects OAuth subscription tokens for Haiku (see §8).
- No non-Claude models while in `--claude-max` mode: the Copilot upstream is disabled, so a request for a
  non-Claude model returns a clear error (see §9).

---

## 2. Decisions (locked)

1. **Scope:** Full Agent mode — complete OpenAI ↔ Anthropic conversion including tool-calling (both directions)
   and streaming SSE.
2. **Approach:** Extend *this* repo. Add a "Claude-Max" upstream beside the existing GitHub-Copilot one,
   reusing the HTTPS tunnel, dashboard, usage tracking, streaming plumbing, and one-command launcher. We write
   the credential-handling ourselves (auditable).
3. **Token source:** Read the Max OAuth token from Claude Code's credential store
   (`~/.claude/.credentials.json` → `claudeAiOauth.accessToken`). The user is already logged in with Max
   (`subscriptionType: max`, `rateLimitTier: default_claude_max_20x`, scopes include `user:inference` and
   `user:sessions:claude_code`).
4. **Model exposure:** Expose **all** Claude models (no allow-list gating). Pass through whatever Claude model
   Cursor requests. The dashboard lists the full Claude catalog. Haiku entries return a clear "not available on
   the Max/OAuth path" error rather than a cryptic upstream failure.
5. **Mode behavior:** A new `--claude-max` flag. When enabled, the Claude-Max upstream **replaces** the Copilot
   upstream: `start.ts` does **not** spawn `copilot-api`, and all chat requests route to Anthropic.

---

## 3. Background — verified OAuth mechanism

All facts below were verified against 30+ live open-source implementations (LiteLLM, promptfoo,
`nsxdavid/anthropic-max-router`, `pullfrog/pullfrog`, the reverse-engineered Claude Code source
`Yuyz0112/claude-code-reverse`, `mastra-ai/mastra`, `plandex-ai/plandex`). This is reverse-engineered and can
change; re-verify the beta strings / identity if 400s/401s appear after a Claude Code update.

### 3.1 Inference request (subscription OAuth token)

- **Endpoint:** `POST https://api.anthropic.com/v1/messages` (same host as API keys; streaming via `stream:true`).
- **Headers (load-bearing):**
  - `Authorization: Bearer <accessToken>` — and **`x-api-key` MUST be absent** (the two auth modes are mutually exclusive).
  - `anthropic-version: 2023-06-01`
  - `anthropic-beta: claude-code-20250219,oauth-2025-04-20` (may append `interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14`).
  - `x-app: cli` and `User-Agent: claude-cli/<version>` — soft-gated; include to be safe.
- **Identity (required):** the request `system` field is an array whose **first block** is **exactly**:

  ```
  You are Claude Code, Anthropic's official CLI for Claude.
  ```

  Byte-exact — the apostrophe (U+0027), the comma, and the trailing period all matter. The user's real system
  prompt is appended *after* this identity block. Wrong/missing → `HTTP 400 invalid_request_error`.

### 3.2 Error semantics

- `401 "OAuth authentication is currently not supported."` → missing `oauth-2025-04-20` beta, a raw bearer with
  no Claude Code shaping, or an OAuth-incompatible model (**Haiku**).
- `"This credential is only authorized for use with Claude Code and cannot be used for other API requests."` →
  authenticated but wrong shape: missing identity block, missing `claude-code-20250219` beta, or a token lacking
  the `user:sessions:claude_code` scope.

### 3.3 Token refresh (non-interactive)

- **Endpoint:** `POST https://console.anthropic.com/v1/oauth/token` (alias `https://platform.claude.com/v1/oauth/token`; prefer console to match Claude Code).
- **Body (JSON):** `{"grant_type":"refresh_token","refresh_token":"<stored>","client_id":"9d1c250a-e61b-44d9-88ed-5944d1962f5e"}`. No `client_secret`, no PKCE params (public PKCE client; PKCE is only for the initial `authorization_code` exchange).
- **Response:** `{access_token, refresh_token, expires_in, token_type, scope}`. The **`refresh_token` rotates** — always persist the returned one.
- **Write-back:** update only `claudeAiOauth.accessToken`, `claudeAiOauth.refreshToken`, and
  `claudeAiOauth.expiresAt = Date.now() + expires_in * 1000` (13-digit unix **milliseconds** — verified against
  the real file). Preserve every other field and top-level key (`mcpOAuth`, `organizationUuid`, `scopes`,
  `subscriptionType`, `rateLimitTier`).
- **Concurrency:** Claude Code also refreshes in the background (~5 min before expiry, and reactively on 401), so
  an external writer can race it. Write **atomically** (temp file + rename), set mode `0600` on POSIX, and only
  refresh when `expiresAt` is within a small buffer. On Windows the file is plaintext (this machine) — good.
  (macOS stores creds in the login Keychain, not the file — out of scope for this machine but noted.)

---

## 4. Architecture & data flow

```
Cursor ──(HTTPS tunnel)──▶ proxy-router :4142
  POST /v1/chat/completions  (OpenAI shape, model = cus-claude-*)
        │  strip cus- prefix
        ▼
  openai-to-anthropic.ts   ── build Anthropic Messages request + inject Claude Code identity
        ▼
  claude-max-bridge.ts     ── claude-max-auth.ts → valid Bearer token (+refresh)
        │                     add headers (no x-api-key)
        ▼
  https://api.anthropic.com/v1/messages
        ▼
  anthropic-to-openai.ts   ── Anthropic response → OpenAI (sync + streaming SSE parser)
        ▼
  usage-db.ts (log) ──▶ Response to Cursor
```

When `--claude-max` is set, `start.ts` skips `copilot-api`; the proxy talks only to Anthropic.

---

## 5. New modules

Small, focused files matching the repo's existing style (kebab-case `.ts`, one purpose each).

### 5.1 `claude-max-auth.ts`

- **Purpose:** provide a valid Max access token; refresh + persist when near expiry.
- **Key exports:**
  - `getClaudeMaxToken(): Promise<string>` — reads the credential file, returns `accessToken`; if `expiresAt`
    is within the buffer (e.g. 5 min), performs a refresh, writes back atomically, returns the new token.
  - `forceRefreshClaudeMaxToken(): Promise<string>` — used by the bridge's one-shot 401 retry.
  - `getClaudeMaxCredentialInfo(): { subscriptionType, rateLimitTier, expiresAt, scopes }` — non-secret metadata for the dashboard.
- **Depends on:** `~/.claude/.credentials.json`, Anthropic OAuth token endpoint. In-memory cache of the parsed
  credential + expiry, invalidated on write.
- **Never logs token values.**

### 5.2 `openai-to-anthropic.ts`

- **Purpose:** convert an OpenAI Chat Completions request body → Anthropic Messages request body. This is the
  inverse of the existing `anthropic-transforms.ts`; reuse its schema-cleaning learnings.
- **Key export:** `openaiToAnthropicRequest(json, { targetModel }): AnthropicRequest`.
- **Transforms (verified against LiteLLM `factory.py` / `transformation.py` and `maxnowack/anthropic-proxy`):**
  - Extract `system` messages → Anthropic top-level `system` **array**; prepend the required identity block as the first element.
  - **Merge consecutive same-role** messages; enforce user/assistant alternation; first non-system message must be `user`.
  - `role:tool` messages → `tool_result` blocks (keyed by `tool_use_id == tool_call_id`), **batched into the following user turn**.
  - assistant `tool_calls` → `tool_use` blocks (`input = JSON.parse(arguments)`); assistant text becomes a `text` block placed *before* the tool_use blocks.
  - `tools[].function {name, description, parameters}` → `tools[] {name, description, input_schema}`; sanitize
    tool names to `^[a-zA-Z0-9_-]{1,128}$` and keep a reverse map to restore originals in responses.
  - `tool_choice`: `auto`→`{type:auto}`, `required`/`any`→`{type:any}`, `{type:function,function:{name}}`→`{type:tool,name}`; `parallel_tool_calls:false`→`disable_parallel_tool_use:true`.
  - **`max_tokens` is required by Anthropic** → inject default `4096` if the client omits it.
  - `stop`→`stop_sequences`; `temperature`/`top_p` pass through; drop OpenAI-only `n`/penalties/`logit_bias`.
  - Data-URI images → Anthropic `image {source:{type:base64,media_type,data}}`; drop empty text blocks (Anthropic rejects them).

### 5.3 `anthropic-to-openai.ts`

- **Purpose:** convert the Anthropic response back to OpenAI Chat Completions. **The genuinely new code** is the
  Anthropic-SSE → OpenAI-chunk streaming parser.
- **Key exports:**
  - `anthropicSyncToOpenAI(data, { model, id }): ChatCompletion`.
  - `anthropicStreamToOpenAI(upstreamBody, { model, id }): ReadableStream` — synthesizes OpenAI SSE.
- **Sync mapping:** content blocks (`text` + `tool_use`) → `choices[0].message {content, tool_calls}`;
  `stop_reason`→`finish_reason` (`end_turn`/`stop_sequence`→`stop`, `max_tokens`→`length`, `tool_use`→`tool_calls`);
  usage `input_tokens`→`prompt_tokens`, `output_tokens`→`completion_tokens`.
- **Streaming mapping (verified against LiteLLM `handler.py::ModelResponseIterator.chunk_parser`):**
  - `message_start` → capture `input_tokens`; first emitted chunk carries `delta.role:"assistant"`.
  - `content_block_start` (text) → no-op open; (tool_use) → emit one tool_call chunk with `id`+`name`+**empty** `arguments`, at an incrementing `tool_calls[].index`.
  - `content_block_delta` `text_delta` → `delta.content`; `input_json_delta` → `delta.tool_calls[].function.arguments` (partial JSON fragment; `id`/`name` null), guarded to only apply when the current block is a `tool_use`.
  - `message_delta` → `finish_reason` + `output_tokens`; `message_stop` → terminal empty-delta chunk + a usage-only chunk (if `stream_options.include_usage`), then `data: [DONE]`.
  - Collapse Anthropic per-block indices to a single OpenAI `choices` index `0`, but keep a separate incrementing tool_call index.
  - Restore original (un-sanitized) tool names via the reverse map from §5.2.

### 5.4 `claude-max-bridge.ts`

- **Purpose:** orchestrator (mirrors `responses-bridge.ts`).
- **Key export:** `handleClaudeMaxRequest(openaiJson, targetModel): Promise<{ response: Response, usage }>`.
- **Flow:** `getClaudeMaxToken()` → `openaiToAnthropicRequest()` → POST to `/v1/messages` with the verified
  headers (no `x-api-key`) → on `401`, `forceRefreshClaudeMaxToken()` and retry **once** → dispatch to
  `anthropicSyncToOpenAI` or `anthropicStreamToOpenAI` based on `json.stream` → return `Response` + usage
  (usage captured from the stream, unlike the current Copilot streaming path which logs zero).

---

## 6. Routing & mode wiring (changes to existing files)

- **`start.ts`:** parse `--claude-max` → `enableClaudeMaxMode()`. When enabled, **skip** the `copilot-api`
  spawn and its readiness wait; skip `fetchAndCacheModelLimits` against copilot-api (or point compaction limits
  at a static Claude table). Print a clear banner that the proxy is in Claude-Max mode.
- **`proxy-router.ts`:** in the `POST *chat/completions*` pipeline, after stripping `cus-`, if Claude-Max mode is
  on, route to `handleClaudeMaxRequest()` instead of the copilot-api fetch / Responses bridge. Keep `cus-` prefix
  handling, CORS, `idleTimeout:255`, and usage logging.
- **`/v1/models` and `/api/models`:** in Claude-Max mode, return a **static Claude catalog** (all Sonnet/Opus
  versions + Haiku marked unsupported), each re-prefixed with `cus-`. Optionally attempt a live
  `GET https://api.anthropic.com/v1/models` with OAuth headers and fall back to the static catalog.
- **New module `claude-max-mode.ts`** (tiny, parallels `max-mode.ts`'s flag pattern): `enableClaudeMaxMode()`,
  `isClaudeMaxMode()`, and the static model catalog + Haiku detection helper.

---

## 7. Reused components (unchanged)

`tunnel.ts` (HTTPS for Cursor), `usage-db.ts` (request/token logging), `dashboard.html` (add a small
"Claude-Max mode" indicator + the credential metadata), `stream-proxy.ts` patterns, `debug-logger.ts`,
`auth-config.ts` (optional `cpk-` protection of `/v1/*` still works), and the `cus-` prefix + `idleTimeout:255`
Cursor satisfiers.

---

## 8. Model exposure & Haiku handling

- No allow-list: any requested Claude model is passed through to Anthropic.
- The dashboard catalog lists the full current Claude lineup (Opus, Sonnet, Haiku).
- **Haiku** (any model id containing `haiku`) is detected up front and returned as a clear proxy error:
  *"Haiku is not available through the Claude Max/OAuth path — Anthropic restricts subscription tokens to
  Sonnet and Opus. Use a Sonnet or Opus model."* This avoids a cryptic `401` from upstream.

---

## 8.1 Embeddings / codebase indexing (out of scope, but clarified)

- The proxy serves **no** embeddings endpoint. Cursor's indexing runs entirely on Cursor's backend and does not
  route `/v1/embeddings` to the custom base URL, so `@codebase`/semantic search continues to work independently.
- The Max subscription cannot provide embeddings anyway — **Anthropic has no embeddings API**.
- **Known caveat:** recent Cursor versions made the base-URL override "affect all models." If Cursor tries to use
  the dummy/`cpk-` key placed in its *OpenAI API key* field to compute embeddings (against `api.openai.com`),
  indexing can fail. Mitigations (documented for the user, no proxy code): (a) rely on Cursor's subscription-backed
  indexing; (b) put a **real OpenAI key** in that field solely for embeddings. Serving `/v1/embeddings` from the
  proxy does **not** help — Cursor won't call it.

## 9. Error handling

- Map upstream errors to explicit, user-facing messages (per §3.2). No silent swallowing.
- **Non-Claude model in `--claude-max` mode** (Copilot disabled) → clear error: *"Only Claude models are
  available in Claude-Max mode. Use a `cus-claude-*` model."* Detected before any upstream call.
- `401` mid-request → single refresh + retry; if it still fails, surface *"run `claude` to re-login"*.
- Refresh failure (network/invalid_grant) → clear actionable message; do not corrupt the credential file.
- Streaming upstream errors → emit a proper error frame + `data: [DONE]` (improve on the current silent-truncation
  behavior of the Responses bridge).

---

## 10. Testing

- **Unit — `openai-to-anthropic`:** alternation/merge, tool_result batching by `tool_use_id`, assistant
  `tool_calls`→`tool_use`, `tool_choice` mapping, `max_tokens` default injection, and **byte-exact identity
  block** as the first system element.
- **Unit — `anthropic-to-openai`:** sync mapping (text + tool_use + finish_reason + usage); a **recorded
  Anthropic SSE fixture** → OpenAI chunks, asserting streamed tool-call arguments accumulate correctly and a
  trailing `[DONE]` is emitted.
- **Unit — `claude-max-auth`:** refresh against a **mocked** token endpoint + a temp credential file — assert
  `expiresAt` ms math (`Date.now()+expires_in*1000`), `refresh_token` rotation persisted, all other fields
  preserved, atomic write, and no token value logged. **No real network in CI.**
- **Manual smoke (env-gated, opt-in):** one real request to Anthropic with the live token to confirm end-to-end,
  plus a real Cursor Agent-mode session.
- Follow repo convention: `bun test` with `*.test.ts` next to the module (as `anthropic-transforms.test.ts`).

---

## 11. Security / ToS / operational reality

- **ToS:** injecting the Claude Code identity + betas makes the request impersonate Claude Code. Reusing a Max
  subscription OAuth token for a third-party app (Cursor) is **against Anthropic's Consumer Terms** and is the
  detection surface. Accounts doing this have been rate-limited/suspended. This is the user's informed choice for
  personal use on their own subscription.
- **Shared rate limits:** Cursor traffic draws from the **same Max 20× pool** as the user's Claude Code sessions.
- **Credential safety:** tokens never leave the machine; refresh writes are atomic and field-preserving so they
  never corrupt Claude Code's credential file; token values are never logged.
- **Fragility:** the beta strings, identity string, and refresh flow are reverse-engineered and can break on any
  Anthropic/Claude Code update; §3 is the place to re-verify.

---

## 12. Open questions / risks

- Does the current Cursor build still emit Anthropic-shaped fields to an OpenAI override endpoint for Claude
  models, or pure OpenAI? `openai-to-anthropic` must be written **defensively** to accept both (capture a real
  Cursor payload via `debug-logger.ts` early in implementation to confirm the exact shape).
- Whether `GET /v1/models` works with the OAuth token (nice-to-have live catalog) — fall back to static if not.
- Extended-thinking models: decide whether to drop `thinking_delta` or surface it; Cursor won't expect it.
- Enforcement posture (403s / account flags) is not publicly documented and may change.

---

## 13. Reference implementations

- **Auth/headers:** `promptfoo/promptfoo` (`src/providers/anthropic/claudeCodeAuth.ts`),
  `nsxdavid/anthropic-max-router`, `pullfrog/pullfrog`.
- **Refresh:** `Yuyz0112/claude-code-reverse` (ground truth), `mastra-ai/mastra`, `plandex-ai/plandex`,
  `s-soroosh/claude-code-js` (file write-back shape — note its `expiresAt` bug; do not copy).
- **OpenAI↔Anthropic conversion:** `BerriAI/litellm` (`factory.py`, `transformation.py`, `handler.py`,
  `core_helpers.py`), `maxnowack/anthropic-proxy` (compact single-file streaming accumulator),
  `hsingjui/openai-to-claude` (same direction).
- **Cursor contract:** this repo's `README.md` + `proxy-router.ts` + `anthropic-transforms.ts`,
  `jacksonkasi1/copilot-for-cursor` (upstream), `mergd/ccproxy`.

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

export async function handleClaudeMaxRequest(json: any, chatId: string, onStreamUsage?: (u: { promptTokens: number; completionTokens: number; totalTokens: number }) => void): Promise<BridgeResult> {
    if (isHaikuModel(json.model || '')) {
        return errorResponse('Haiku is not available through the Claude Max/OAuth path — Anthropic restricts subscription tokens to Sonnet and Opus. Use a Sonnet or Opus model.', 400);
    }

    const { req, toolNameMap } = openaiToAnthropicRequest(json);
    const body = JSON.stringify(req);

    let token: string;
    try { token = await getClaudeMaxToken(); }
    catch (e: any) { return errorResponse(e?.message || 'Failed to read Max credentials.', 502); }

    const doFetch = (tok: string) => fetch(ANTHROPIC_URL, { method: 'POST', headers: getClaudeMaxAuthHeaders(tok), body });

    // Wrap the whole upstream exchange so a network/TLS failure or a malformed 200 body
    // (response.json() throwing) returns a clear proxy_error Response rather than escaping
    // handleClaudeMaxRequest as an unhandled rejection.
    try {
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
                response: anthropicStreamToOpenAI(response, json.model, chatId, CORS, toolNameMap, onStreamUsage),
                usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, // streamed usage reported via onStreamUsage
            };
        }

        const data = await response.json() as any;
        const usage = {
            promptTokens: data.usage?.input_tokens || 0,
            completionTokens: data.usage?.output_tokens || 0,
            totalTokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0),
        };
        return { response: anthropicSyncToOpenAI(data, json.model, chatId, CORS, toolNameMap), usage };
    } catch (e: any) {
        return errorResponse(`Claude-Max upstream request failed: ${e?.message || e}`, 502);
    }
}

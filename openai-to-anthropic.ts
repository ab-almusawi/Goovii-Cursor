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
            const resultText = toContentString(m.content);
            const block = { type: 'tool_result', tool_use_id: sanitizeId(m.tool_call_id), content: resultText.trim() ? resultText : '(empty result)' };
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

    // parallel_tool_calls:false must be honored even when tool_choice is absent.
    if (json.parallel_tool_calls === false && req.tool_choice === undefined) {
        req.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
    }

    return { req, toolNameMap };
}

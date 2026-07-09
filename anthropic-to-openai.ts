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

export function anthropicStreamToOpenAI(response: Response, model: string, chatId: string, corsHeaders: any, toolNameMap?: Map<string, string>, onUsage?: (u: { promptTokens: number; completionTokens: number; totalTokens: number }) => void): Response {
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
                controller.enqueue(encoder.encode(chunk(withRole({ content: `\n[upstream error: ${event.error?.message || 'unknown'}]` }))));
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
                        controller.enqueue(encoder.encode(chunk(withRole({}), finishReason)));
                        const usageChunk = { id: chatId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } };
                        controller.enqueue(encoder.encode(`data: ${JSON.stringify(usageChunk)}\n\n`));
                        try { onUsage?.({ promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }); } catch {}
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
                    try { onUsage?.({ promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }); } catch {}
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                    controller.close();
                } catch {}
            }
        },
    });

    return new Response(stream, { status: 200, headers: { ...corsHeaders, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
}

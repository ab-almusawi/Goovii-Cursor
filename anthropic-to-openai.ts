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

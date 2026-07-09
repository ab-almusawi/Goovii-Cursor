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

  it('emits role assistant even when the stream has zero content blocks', async () => {
    const upstream = sse([
      { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 0 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
      { type: 'message_stop' },
    ]);
    const chunks = await collect(anthropicStreamToOpenAI(upstream, 'm', 'id', CORS));
    const roleChunk = chunks.find(c => c.choices[0]?.delta?.role === 'assistant');
    expect(roleChunk).toBeDefined();
    const finish = chunks.find(c => c.choices[0]?.finish_reason);
    expect(finish.choices[0].finish_reason).toBe('stop');
  });

  it('upstream error event yields exactly one finish_reason chunk', async () => {
    const upstream = sse([
      { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
      { type: 'error', error: { message: 'boom' } },
    ]);
    const chunks = await collect(anthropicStreamToOpenAI(upstream, 'm', 'id', CORS));
    const finishChunks = chunks.filter(c => c.choices[0]?.finish_reason);
    expect(finishChunks.length).toBe(1);
    const textOut = chunks.map(c => c.choices[0]?.delta?.content || '').join('');
    expect(textOut).toContain('upstream error: boom');
  });

  it('streams multiple sequential tool calls to distinct indexes', async () => {
    const upstream = sse([
      { type: 'message_start', message: { usage: { input_tokens: 6, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_a', name: 'read' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"p":"a"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_b', name: 'write' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"p":"b"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ]);
    const chunks = await collect(anthropicStreamToOpenAI(upstream, 'm', 'id', CORS));
    const opens = chunks.filter(c => c.choices[0]?.delta?.tool_calls?.[0]?.id);
    expect(opens[0].choices[0].delta.tool_calls[0]).toMatchObject({ index: 0, id: 'toolu_a', function: { name: 'read', arguments: '' } });
    expect(opens[1].choices[0].delta.tool_calls[0]).toMatchObject({ index: 1, id: 'toolu_b', function: { name: 'write', arguments: '' } });
    const argsFor = (idx: number) => chunks
      .flatMap(c => c.choices[0]?.delta?.tool_calls || [])
      .filter((t: any) => t.index === idx)
      .map((t: any) => t.function?.arguments || '')
      .join('');
    expect(argsFor(0)).toBe('{"p":"a"}');
    expect(argsFor(1)).toBe('{"p":"b"}');
  });

  it('calls onUsage once with the final token counts after the stream completes', async () => {
    const upstream = sse([
      { type: 'message_start', message: { usage: { input_tokens: 11, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ]);
    const calls: any[] = [];
    const onUsage = (u: any) => calls.push(u);
    const resp = anthropicStreamToOpenAI(upstream, 'm', 'id', CORS, undefined, onUsage);
    await resp.text();
    expect(calls.length).toBe(1);
    expect(calls[0]).toEqual({ promptTokens: 11, completionTokens: 4, totalTokens: 15 });
  });
});

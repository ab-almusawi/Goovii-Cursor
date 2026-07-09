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

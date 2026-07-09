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

  it('honors parallel_tool_calls:false even when tool_choice is absent', () => {
    const { req } = openaiToAnthropicRequest({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } } }],
      parallel_tool_calls: false,
    });
    expect(req.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
  });

  it('substitutes a placeholder for empty tool_result content', () => {
    const { req } = openaiToAnthropicRequest({
      model: 'm', messages: [
        { role: 'user', content: 'run' },
        { role: 'assistant', content: '', tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_1', content: '' },
      ],
    });
    const user = req.messages[2];
    expect(user.role).toBe('user');
    expect(user.content[0]).toEqual({ type: 'tool_result', tool_use_id: 'call_1', content: '(empty result)' });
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

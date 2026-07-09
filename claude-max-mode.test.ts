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

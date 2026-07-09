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

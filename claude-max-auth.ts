// claude-max-auth.ts
// Reads the Max-subscription OAuth token from Claude Code's credential store and
// refreshes it non-interactively when near expiry. Never logs token values.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

const TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

const ANTHROPIC_BETA =
    'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14';

interface ClaudeAiOauth {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scopes?: string[];
    subscriptionType?: string;
    rateLimitTier?: string;
    [key: string]: unknown;
}
interface CredentialsFile {
    claudeAiOauth?: ClaudeAiOauth;
    [key: string]: unknown;
}

function credentialsPath(): string {
    return process.env.CLAUDE_CREDENTIALS_PATH || join(homedir(), '.claude', '.credentials.json');
}

function readCredentials(): CredentialsFile {
    const path = credentialsPath();
    if (!existsSync(path)) {
        throw new Error(`Claude Code credentials not found at ${path}. Run \`claude\` and /login with your Max subscription.`);
    }
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as CredentialsFile;
    if (!parsed.claudeAiOauth?.accessToken) {
        throw new Error('No claudeAiOauth.accessToken in credentials — log in to Claude Code with your Max subscription.');
    }
    return parsed;
}

function writeCredentialsAtomic(creds: CredentialsFile): void {
    const path = credentialsPath();
    const tmp = join(dirname(path), `.credentials.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(tmp, JSON.stringify(creds, null, 2), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, path);
}

async function refreshAccessToken(refreshToken: string): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
    const resp = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT_ID }),
    });
    if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Token refresh failed (${resp.status}). Run \`claude\` to re-login. Detail: ${text.slice(0, 200)}`);
    }
    return await resp.json() as any;
}

function persistRefreshed(creds: CredentialsFile, r: { access_token: string; refresh_token?: string; expires_in: number }): string {
    const o = creds.claudeAiOauth!;
    o.accessToken = r.access_token;
    if (r.refresh_token) o.refreshToken = r.refresh_token; // rotates
    o.expiresAt = Date.now() + r.expires_in * 1000;         // seconds -> ms
    writeCredentialsAtomic(creds);
    return o.accessToken;
}

export async function getClaudeMaxToken(): Promise<string> {
    const creds = readCredentials();
    const o = creds.claudeAiOauth!;
    if (typeof o.expiresAt === 'number' && o.expiresAt - Date.now() > REFRESH_BUFFER_MS) {
        return o.accessToken;
    }
    const r = await refreshAccessToken(o.refreshToken);
    return persistRefreshed(creds, r);
}

export async function forceRefreshClaudeMaxToken(): Promise<string> {
    const creds = readCredentials();
    const r = await refreshAccessToken(creds.claudeAiOauth!.refreshToken);
    return persistRefreshed(creds, r);
}

export function getClaudeMaxAuthHeaders(token: string): Record<string, string> {
    return {
        'authorization': `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': ANTHROPIC_BETA,
        'x-app': 'cli',
        'user-agent': 'claude-cli/1.0.0 (external, copilot-for-cursor)',
        'content-type': 'application/json',
    };
}

export function getClaudeMaxCredentialInfo(): { subscriptionType?: string; rateLimitTier?: string; expiresAt?: number; scopes?: string[] } {
    try {
        const o = readCredentials().claudeAiOauth!;
        return { subscriptionType: o.subscriptionType, rateLimitTier: o.rateLimitTier, expiresAt: o.expiresAt, scopes: o.scopes };
    } catch {
        return {};
    }
}

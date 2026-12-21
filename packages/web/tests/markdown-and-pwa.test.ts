import { describe, expect, it, vi } from 'vitest';
import { createApiClient, YiDotApiError } from '../src/api/client.js';
import { parseSafeMarkdown, sanitizeLinkUrl } from '../src/conversation/safe-markdown.js';
import { classifyFetchStrategy } from '../src/pwa/sw-policy.js';

describe('Safe Markdown AST (INV-WEB-06)', () => {
  it('allows only https, http, and mailto URLs', () => {
    expect(sanitizeLinkUrl('https://example.com/a')).toBe('https://example.com/a');
    expect(sanitizeLinkUrl('http://localhost:3000/test')).toBe('http://localhost:3000/test');
    expect(sanitizeLinkUrl('mailto:user@example.com')).toBe('mailto:user@example.com');
    expect(sanitizeLinkUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeLinkUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeLinkUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeLinkUrl('not-a-url')).toBeNull();
  });

  it('neutralizes raw HTML and unsafe links while preserving safe markdown structures', () => {
    const input = [
      '# Title',
      '',
      'Hello **bold** and `code` with [safe](https://example.com) and [bad](javascript:alert(1)).',
      '<script>alert(1)</script> <img src=x onerror=alert(1)>',
      '',
      '- item one',
      '- item two',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');

    const blocks = parseSafeMarkdown(input);
    expect(blocks[0]).toEqual({ kind: 'heading', level: 1, inlines: [{ kind: 'text', value: 'Title' }] });
    const serialized = JSON.stringify(blocks);
    expect(serialized).not.toContain('"href":"javascript:');
    expect(serialized).toContain('"href":"https://example.com/"');
    expect(blocks.some((b) => b.kind === 'list' && b.items.length === 2)).toBe(true);
    expect(blocks.some((b) => b.kind === 'code_block' && b.lang === 'ts')).toBe(true);
  });
});

describe('PWA Service Worker policy (INV-WEB-08)', () => {
  it('forces /api/*, /api/ws, and all non-GET requests to network_only', () => {
    expect(classifyFetchStrategy('/api/sessions/1/messages', 'POST')).toBe('network_only');
    expect(classifyFetchStrategy('/api/sessions/1/snapshot', 'GET')).toBe('network_only');
    expect(classifyFetchStrategy('/api/approvals/1/decision', 'POST')).toBe('network_only');
    expect(classifyFetchStrategy('/api/ws', 'GET')).toBe('network_only');
    expect(classifyFetchStrategy('/anything', 'DELETE')).toBe('network_only');
  });

  it('caches hashed /assets/* and uses network_first for HTML shell routes', () => {
    expect(classifyFetchStrategy('/assets/index-abc123.js', 'GET')).toBe('cache_first');
    expect(classifyFetchStrategy('/assets/main-xyz.css', 'GET')).toBe('cache_first');
    expect(classifyFetchStrategy('/', 'GET')).toBe('network_first');
    expect(classifyFetchStrategy('/settings', 'GET')).toBe('network_first');
  });
});

describe('ApiClient strict Zod safeParse boundary', () => {
  it('rejects malformed server responses with YiDotApiError protocol_mismatch', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ wrong: 'shape' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const client = createApiClient('', mockFetch);
    await expect(client.getMe()).rejects.toBeInstanceOf(YiDotApiError);
    await expect(client.getMe()).rejects.toMatchObject({ code: 'PROTOCOL_MISMATCH' });
  });
});

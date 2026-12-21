export type MarkdownInline =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'strong'; readonly value: string }
  | { readonly kind: 'em'; readonly value: string }
  | { readonly kind: 'code'; readonly value: string }
  | { readonly kind: 'link'; readonly label: string; readonly href: string };

export type MarkdownBlock =
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3; readonly inlines: readonly MarkdownInline[] }
  | { readonly kind: 'paragraph'; readonly inlines: readonly MarkdownInline[] }
  | { readonly kind: 'code_block'; readonly lang: string; readonly code: string }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly (readonly MarkdownInline[])[] };

const ALLOWED_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

/**
 * Allows strictly https:, http:, and mailto: URLs.
 * Rejects javascript:, data:, vbscript:, relative ambiguous URIs, and malformed input (INV-WEB-06).
 */
export function sanitizeLinkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_PROTOCOLS.has(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

const INLINE_TOKEN_RE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)|(\[[^\]\n]+\]\([^)\n]+\))/g;

function parseInlines(input: string): readonly MarkdownInline[] {
  const out: MarkdownInline[] = [];
  let lastIndex = 0;

  for (const match of input.matchAll(INLINE_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      out.push({ kind: 'text', value: input.slice(lastIndex, index) });
    }
    const token = match[0];
    if (match[1] !== undefined) {
      out.push({ kind: 'code', value: token.slice(1, -1) });
    } else if (match[2] !== undefined) {
      out.push({ kind: 'strong', value: token.slice(2, -2) });
    } else if (match[3] !== undefined) {
      out.push({ kind: 'em', value: token.slice(1, -1) });
    } else if (match[4] !== undefined) {
      const splitIdx = token.indexOf('](');
      const label = token.slice(1, splitIdx);
      const rawUrl = token.slice(splitIdx + 2, -1);
      const safeHref = sanitizeLinkUrl(rawUrl);
      if (safeHref !== null) {
        out.push({ kind: 'link', label, href: safeHref });
      } else {
        out.push({ kind: 'text', value: label });
      }
    }
    lastIndex = index + token.length;
  }

  if (lastIndex < input.length) {
    out.push({ kind: 'text', value: input.slice(lastIndex) });
  }
  return out;
}

/**
 * Pure safe-subset Markdown AST parser (INV-WEB-06).
 * Raw HTML is preserved strictly as plain text nodes — never parsed or injected as HTML.
 */
export function parseSafeMarkdown(source: string): readonly MarkdownBlock[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    if (line.startsWith('```')) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').startsWith('```')) {
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code_block', lang, code: codeLines.join('\n') });
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (headingMatch?.[1] !== undefined && headingMatch[2] !== undefined) {
      const len = headingMatch[1].length;
      const level: 1 | 2 | 3 = len === 1 ? 1 : len === 2 ? 2 : 3;
      blocks.push({ kind: 'heading', level, inlines: parseInlines(headingMatch[2].trim()) });
      i += 1;
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      const items: Array<readonly MarkdownInline[]> = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i] ?? '')) {
        items.push(parseInlines((lines[i] ?? '').replace(/^[-*]\s+/, '')));
        i += 1;
      }
      blocks.push({ kind: 'list', ordered: false, items });
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: Array<readonly MarkdownInline[]> = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i] ?? '')) {
        items.push(parseInlines((lines[i] ?? '').replace(/^\d+\.\s+/, '')));
        i += 1;
      }
      blocks.push({ kind: 'list', ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim().length > 0 &&
      !(lines[i] ?? '').startsWith('```') &&
      !/^#{1,3}\s+/.test(lines[i] ?? '') &&
      !/^[-*]\s+/.test(lines[i] ?? '') &&
      !/^\d+\.\s+/.test(lines[i] ?? '')
    ) {
      paraLines.push(lines[i] ?? '');
      i += 1;
    }
    blocks.push({ kind: 'paragraph', inlines: parseInlines(paraLines.join('\n')) });
  }

  return blocks;
}

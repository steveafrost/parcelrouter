import { TextDecoder } from 'util';

// Mail is fetched as raw RFC822 source. Searching that source directly treats
// Return-path bounce addresses, DKIM signatures, CSS and tracking links as
// message content: a 15-digit bounce id became a "FedEx tracking number" and a
// DKIM t= Unix timestamp became a "DHL tracking number". Decode the MIME body
// into readable text before any parser sees it.

const MIME_HEADER_LINE_RE =
  /^(?:Return-path|Received|Delivered-To|DKIM-Signature|From|To|Date|Subject|Message-ID|MIME-Version|Content-Type):/i;

function looksLikeHeaderBlock(text: string): boolean {
  const lines = text.split(/\r?\n/).filter(line => line.length > 0);
  return (
    lines.length > 0 &&
    MIME_HEADER_LINE_RE.test(lines[0]) &&
    lines.every(line => /^[ \t]/.test(line) || MIME_HEADER_LINE_RE.test(line))
  );
}

export function isRawMimeSource(text: string): boolean {
  if (!text) return false;
  const firstLine = text.slice(0, 600);
  if (!MIME_HEADER_LINE_RE.test(firstLine)) {
    return false;
  }
  return /\r?\n\r?\n/.test(text) || looksLikeHeaderBlock(text);
}

export function htmlToText(html: string): string {
  const named: Record<string, string> = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    zwnj: '',
    zwj: '',
    shy: '',
    thinsp: ' ',
    ensp: ' ',
    emsp: ' ',
    mdash: '-',
    ndash: '-',
    hellip: '...',
    rlm: '',
    lrm: '',
  };

  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6]|table|section)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (_match, code: string) => {
      if (code[0] === '#') {
        const hex = code[1]?.toLowerCase() === 'x';
        const value = parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (Number.isFinite(value)) {
          try {
            return String.fromCodePoint(value);
          } catch {
            return ' ';
          }
        }
        return ' ';
      }
      return named[code.toLowerCase()] ?? ' ';
    })
    .replace(/[\u034f\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitHeaderBody(text: string): { headers: Record<string, string>; body: string } {
  const match = /\r?\n\r?\n/.exec(text);
  if (!match) {
    // A truncated message can arrive with headers but no blank separator.
    // Treat that header block as headers, not as message body text.
    if (looksLikeHeaderBlock(text)) return { headers: parseHeaders(text), body: '' };
    return { headers: {}, body: text };
  }
  const headerBlock = text.slice(0, match.index);
  const body = text.slice(match.index + match[0].length);
  return { headers: parseHeaders(headerBlock), body };
}

function parseHeaders(block: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let current = '';
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] += ' ' + line.trim();
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    current = line.slice(0, colon).trim().toLowerCase();
    headers[current] = line.slice(colon + 1).trim();
  }
  return headers;
}

function mediaType(contentType: string | undefined): string {
  return (contentType || 'text/plain').split(';')[0].trim().toLowerCase();
}

function contentTypeParam(contentType: string | undefined, name: string): string | undefined {
  if (!contentType) return undefined;
  const re = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const match = re.exec(contentType);
  return match ? (match[1] ?? match[2]) : undefined;
}

function decodeCharset(data: Buffer, charset: string | undefined): string {
  const label = (charset || 'utf-8').trim().toLowerCase();
  try {
    return new TextDecoder(label).decode(data);
  } catch {
    return data.toString('utf8');
  }
}

function decodeTransfer(body: string, encoding: string | undefined, charset: string | undefined): string {
  const normalized = (encoding || '7bit').trim().toLowerCase();
  if (normalized === 'base64') {
    const bytes = Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
    return decodeCharset(bytes, charset);
  }
  if (normalized === 'quoted-printable') {
    const binary = body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    return decodeCharset(Buffer.from(binary, 'latin1'), charset);
  }
  return body;
}

interface TextPart {
  type: 'text/plain' | 'text/html';
  text: string;
}

function collectTextParts(headers: Record<string, string>, body: string, depth: number): TextPart[] {
  if (depth > 8) return [];
  const contentType = headers['content-type'] || 'text/plain';
  const type = mediaType(contentType);

  if (type.startsWith('multipart/')) {
    const boundary = contentTypeParam(contentType, 'boundary');
    if (!boundary) return [];
    const segments = body.split(`--${boundary}`).slice(1);
    const out: TextPart[] = [];
    for (const segment of segments) {
      if (segment.startsWith('--')) break;
      const child = segment.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      if (!child.trim()) continue;
      const split = splitHeaderBody(child);
      out.push(...collectTextParts(split.headers, split.body, depth + 1));
    }
    return out;
  }

  if (type !== 'text/plain' && type !== 'text/html') return [];
  const decoded = decodeTransfer(body, headers['content-transfer-encoding'], contentTypeParam(contentType, 'charset'));
  return [{ type, text: decoded }];
}

function tidyText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractReadableBody(rawSource: string): string {
  const split = splitHeaderBody(rawSource);
  const parts = collectTextParts(split.headers, split.body, 0);
  const plain = parts
    .filter(part => part.type === 'text/plain')
    .map(part => tidyText(part.text))
    .filter(Boolean);
  if (plain.length > 0) return plain.join('\n\n');
  const html = parts
    .filter(part => part.type === 'text/html')
    .map(part => htmlToText(part.text))
    .filter(Boolean);
  return html.join('\n\n');
}

/** Decode raw MIME source if given it; plain bodies pass through unchanged. */
export function normalizeEmailBody(body: string | undefined): string {
  if (!body) return '';
  if (isRawMimeSource(body)) return extractReadableBody(body);
  if (/<\/?[a-z][^>]*>/i.test(body)) return htmlToText(body);
  return body;
}

import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function cacheControlFor(relPosix: string): string {
  if (relPosix.startsWith('assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  if (relPosix === 'index.html' || relPosix === 'sw.js' || relPosix === 'manifest.webmanifest') {
    return 'no-cache';
  }
  return 'public, max-age=3600';
}

function sendStaticError(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

function safeDecodePath(rawPathname: string): string | null {
  try {
    const decoded = decodeURIComponent(rawPathname);
    if (decoded.includes('\0') || decoded.includes('\\')) return null;
    return decoded;
  } catch {
    return null;
  }
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function sendFile(res: http.ServerResponse, absPath: string, relPosix: string): void {
  const ext = path.extname(absPath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  const data = fs.readFileSync(absPath);
  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': cacheControlFor(relPosix),
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

/**
 * Serves built SPA static assets strictly confined inside staticWebDir.
 * Blocks encoded traversal, backslashes, NUL bytes, and symlink escapes.
 * Returns true if the request was handled (including 403/404 for invalid paths).
 */
export function serveStaticWeb(
  staticWebDir: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string,
): boolean {
  if (urlPath.startsWith('/api/')) return false;
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (!fs.existsSync(staticWebDir)) return false;

  const decoded = safeDecodePath(urlPath);
  if (decoded === null) {
    sendStaticError(res, 403, 'Forbidden');
    return true;
  }

  const normalizedRel = path.posix.normalize(decoded).replace(/^\/+/, '');
  if (normalizedRel.startsWith('..') || normalizedRel.includes('/../')) {
    sendStaticError(res, 403, 'Forbidden');
    return true;
  }

  const rootReal = fs.realpathSync(staticWebDir);
  const candidateRel = normalizedRel.length === 0 ? 'index.html' : normalizedRel;
  const candidateAbs = path.resolve(rootReal, candidateRel);

  if (!isInsideRoot(rootReal, candidateAbs)) {
    sendStaticError(res, 403, 'Forbidden');
    return true;
  }

  if (fs.existsSync(candidateAbs)) {
    const candidateReal = fs.realpathSync(candidateAbs);
    if (!isInsideRoot(rootReal, candidateReal)) {
      sendStaticError(res, 403, 'Forbidden');
      return true;
    }
    const stat = fs.statSync(candidateReal);
    if (stat.isFile()) {
      const relPosix = path.relative(rootReal, candidateReal).split(path.sep).join('/');
      sendFile(res, candidateReal, relPosix);
      return true;
    }
  }

  // Missing asset with explicit file extension returns 404; SPA routes fall back to index.html.
  if (path.posix.extname(candidateRel).length > 0) {
    sendStaticError(res, 404, 'Not found');
    return true;
  }

  const indexAbs = path.join(rootReal, 'index.html');
  if (!fs.existsSync(indexAbs)) {
    return false;
  }
  const indexReal = fs.realpathSync(indexAbs);
  if (!isInsideRoot(rootReal, indexReal)) {
    sendStaticError(res, 403, 'Forbidden');
    return true;
  }
  sendFile(res, indexReal, 'index.html');
  return true;
}

import type { IncomingMessage, ServerResponse } from 'node:http';

export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

export function json(res: ServerResponse, status: number, data: unknown, headers: Record<string, string | string[]> = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

export function redirect(res: ServerResponse, url: string, cacheSeconds = 0) {
  res.writeHead(302, { location: url, 'cache-control': cacheSeconds ? `private, max-age=${cacheSeconds}` : 'no-store' });
  res.end();
}

export function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function clientIp(req: IncomingMessage): string {
  const h = req.headers;
  return String(h['x-real-ip'] ?? (String(h['x-forwarded-for'] ?? '').split(',')[0].trim() || req.socket.remoteAddress || '?'));
}

/** Corps de requête : géré à la fois quand Vercel l'a déjà analysé (req.body) et en lecture brute (tests / autres hôtes). */
export async function readBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<any> {
  let b: any = (req as any).body;
  const ctype = String(req.headers['content-type'] ?? '');
  if (b === undefined) {
    const chunks: Buffer[] = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > maxBytes) throw new HttpError(413, 'Requête trop volumineuse'); chunks.push(c as Buffer); }
    b = Buffer.concat(chunks);
  }
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    if (!b) return {};
    try {
      if (ctype.includes('application/json')) return JSON.parse(b);
      if (ctype.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(b));
    } catch { throw new HttpError(400, 'Corps invalide'); }
    return {};
  }
  return b ?? {};
}

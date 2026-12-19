import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { promisify } from 'node:util';
import { requireSecret } from './config.js';
import { one, q } from './db.js';
import { HttpError, parseCookies } from './http.js';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPw(password: string): Promise<string> {
  const salt = randomBytes(16);
  return salt.toString('hex') + '$' + (await scrypt(password, salt, 64)).toString('hex');
}
export async function checkPw(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split('$');
  const cand = await scrypt(password, Buffer.from(salt, 'hex'), 64);
  const ref = Buffer.from(hash, 'hex');
  return cand.length === ref.length && timingSafeEqual(cand, ref);
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sign = (data: string) => createHmac('sha256', requireSecret()).update(data).digest('base64url');
const SESSION_DAYS = 14;

export function makeSession(uid: number): string {
  const payload = b64(JSON.stringify({ uid, exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 }));
  return `${payload}.${sign(payload)}`;
}

export function sessionCookie(req: IncomingMessage, uid: number | null): string {
  const secure = String(req.headers['x-forwarded-proto'] ?? '') === 'https' ? '; Secure' : '';
  const base = `fm_session=${uid === null ? '' : makeSession(uid)}; Path=/; HttpOnly; SameSite=Lax${secure}`;
  return uid === null ? `${base}; Max-Age=0` : `${base}; Max-Age=${SESSION_DAYS * 86400}`;
}

export interface User { id: number; email: string; name: string }

export async function currentUser(req: IncomingMessage): Promise<User> {
  const tok = parseCookies(req).fm_session;
  if (tok) {
    const [payload, sig] = tok.split('.');
    if (payload && sig && sig.length === sign(payload).length && timingSafeEqual(Buffer.from(sig), Buffer.from(sign(payload)))) {
      try {
        const { uid, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (exp > Date.now() / 1000) {
          const u = await one<User>('select id,email,name from photographers where id=$1', [uid]);
          if (u) return u;
        }
      } catch { /* jeton invalide */ }
    }
  }
  throw new HttpError(401, 'Non connecté');
}

/** Limiteur de débit partagé entre instances serverless, stocké en base. */
export async function rateLimit(key: string, max: number, windowSec: number) {
  const r = await one<{ c: number }>("select count(*)::int c from rate_hits where key=$1 and at > now() - ($2::int * interval '1 second')", [key, windowSec]);
  if ((r?.c ?? 0) >= max) throw new HttpError(429, 'Trop de tentatives, réessayez dans quelques minutes.');
  await q('insert into rate_hits(key) values ($1)', [key]);
}

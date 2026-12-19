/** API FaceMeet (une seule fonction Vercel : api/[...path].ts). Mêmes routes que la version Python. */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Zip, ZipPassThrough } from 'fflate';
import { checkPw, currentUser, hashPw, rateLimit, sessionCookie, type User } from './auth.js';
import { cfg } from './config.js';
import { one, q } from './db.js';
import { analyzePhoto, selfieEmbedding, SelfieError } from './facesvc.js';
import { clientIp, HttpError, json, readBody, redirect } from './http.js';
import { getStorage } from './storage.js';

interface Ctx { req: IncomingMessage; res: ServerResponse; p: string[]; query: URLSearchParams }
type Handler = (c: Ctx) => Promise<void>;
const routes: { method: string; re: RegExp; fn: Handler }[] = [];
const route = (method: string, pattern: string, fn: Handler) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '/?$'), fn });

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const origPath = (e: number, p: number, ext: string) => `${e}/${p}.${ext}`;
const thumbPath = (e: number, p: number) => `${e}/${p}.jpg`;

// ───────── validation
const str = (v: unknown, min: number, max: number, label: string): string => {
  if (typeof v !== 'string' || v.trim().length < min || v.length > max) throw new HttpError(422, `${label} invalide`);
  return v.trim();
};
const intParam = (s: string) => { const n = Number(s); if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'Introuvable'); return n; };
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// ───────── auth photographe
route('POST', '/api/auth/register', async ({ req, res }) => {
  if (!cfg().allowRegister) throw new HttpError(403, 'Les inscriptions sont fermées.');
  const b = await readBody(req);
  const email = str(b.email, 5, 200, 'E-mail').toLowerCase();
  if (!EMAIL.test(email)) throw new HttpError(422, 'E-mail invalide');
  const pw = str(b.password, 8, 200, 'Mot de passe');
  await rateLimit('reg:' + clientIp(req), 10, 600);
  const name = b.name ? str(b.name, 1, 100, 'Nom') : email.split('@')[0];
  const r = await one<{ id: number }>('insert into photographers(email,name,pw_hash) values ($1,$2,$3) on conflict (email) do nothing returning id',
    [email, name, await hashPw(pw)]);
  if (!r) throw new HttpError(409, 'Un compte existe déjà avec cet e-mail.');
  json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, r.id) });
});

route('POST', '/api/auth/login', async ({ req, res }) => {
  const b = await readBody(req);
  await rateLimit('log:' + clientIp(req), 10, 600);
  const u = await one<{ id: number; pw_hash: string }>('select id,pw_hash from photographers where email=$1', [String(b.email ?? '').trim().toLowerCase()]);
  if (!u || !(await checkPw(String(b.password ?? ''), u.pw_hash))) throw new HttpError(401, 'E-mail ou mot de passe incorrect.');
  json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, u.id) });
});

route('POST', '/api/auth/logout', async ({ req, res }) => json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(req, null) }));
route('GET', '/api/me', async ({ req, res }) => json(res, 200, await currentUser(req)));

// ───────── événements
async function eventOut(e: any) {
  const s = await one<any>(
    `select count(*)::int photos, coalesce(sum((status='done')::int),0)::int done, coalesce(sum((status='pending')::int),0)::int pending,
            coalesce(sum((status='error')::int),0)::int errors, coalesce(sum(n_faces),0)::int faces, coalesce(sum(hidden::int),0)::int reported
       from photos where event_id=$1 and status<>'uploading'`, [e.id]);
  return { id: e.id, name: e.name, event_date: e.event_date, token: e.token, access_code: e.access_code, retention_days: e.retention_days,
    expires_at: Number(e.expires_ts), searches: e.searches, ...s };
}
const EV_COLS = 'id,photographer_id,name,event_date,token,access_code,retention_days,searches,extract(epoch from expires_at)::float8 expires_ts, extract(epoch from created_at)::float8 created_ts';

async function ownEvent(req: IncomingMessage, idStr: string) {
  const u = await currentUser(req);
  const e = await one<any>(`select ${EV_COLS} from events where id=$1 and photographer_id=$2`, [intParam(idStr), u.id]);
  if (!e) throw new HttpError(404, 'Événement introuvable');
  return { u, e };
}

function eventInput(b: any) {
  const days = b.retention_days === undefined ? cfg().defaultRetentionDays : Number(b.retention_days);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(422, 'Durée de conservation invalide (1–365 jours)');
  const code = typeof b.access_code === 'string' && b.access_code.trim() ? str(b.access_code, 1, 40, 'Code') : null;
  const date = b.event_date ? str(b.event_date, 1, 20, 'Date') : null;
  return { name: str(b.name, 1, 150, 'Nom'), date, days, code };
}

route('GET', '/api/events', async ({ req, res }) => {
  const u = await currentUser(req);
  const rows = (await q(`select ${EV_COLS} from events where photographer_id=$1 order by created_at desc`, [u.id])).rows;
  json(res, 200, await Promise.all(rows.map(eventOut)));
});

route('POST', '/api/events', async ({ req, res }) => {
  const u = await currentUser(req);
  const i = eventInput(await readBody(req));
  const e = await one<any>(
    `insert into events(photographer_id,name,event_date,token,access_code,retention_days,expires_at)
     values ($1,$2,$3,$4,$5,$6, now() + ($6::int * interval '1 day')) returning ${EV_COLS}`,
    [u.id, i.name, i.date, randomBytes(9).toString('base64url'), i.code, i.days]);
  json(res, 200, await eventOut(e));
});

route('GET', '/api/events/:id', async ({ req, res, p }) => json(res, 200, await eventOut((await ownEvent(req, p[0])).e)));

route('PATCH', '/api/events/:id', async ({ req, res, p }) => {
  const { e } = await ownEvent(req, p[0]);
  const i = eventInput(await readBody(req));
  const n = await one<any>(
    `update events set name=$2,event_date=$3,access_code=$4,retention_days=$5, expires_at = created_at + ($5::int * interval '1 day')
      where id=$1 returning ${EV_COLS}`, [e.id, i.name, i.date, i.code, i.days]);
  json(res, 200, await eventOut(n));
});

async function purgeEvent(eventId: number) {
  const st = getStorage();
  await st.removePrefix('originals', String(eventId));
  await st.removePrefix('thumbs', String(eventId));
  await q('delete from events where id=$1', [eventId]); // cascade : photos, visages, tickets
}

route('DELETE', '/api/events/:id', async ({ req, res, p }) => {
  const { e } = await ownEvent(req, p[0]);
  await purgeEvent(e.id);
  json(res, 200, { ok: true });
});

// ───────── photos (photographe)
route('GET', '/api/events/:id/photos', async ({ req, res, p, query }) => {
  const { e } = await ownEvent(req, p[0]);
  const limit = Math.min(Number(query.get('limit')) || 200, 500), offset = Math.max(Number(query.get('offset')) || 0, 0);
  const rows = (await q("select id,filename,status,error,n_faces,hidden::int hidden from photos where event_id=$1 and status<>'uploading' order by id desc limit $2 offset $3",
    [e.id, limit, offset])).rows;
  json(res, 200, rows);
});

/** Étape 1 : le navigateur déclare ses fichiers ; on renvoie une URL d'envoi signée par fichier (il envoie directement à Supabase Storage). */
route('POST', '/api/events/:id/uploads', async ({ req, res, p }) => {
  const { e } = await ownEvent(req, p[0]);
  const b = await readBody(req);
  const files = Array.isArray(b.files) ? b.files : [];
  if (!files.length || files.length > 50) throw new HttpError(400, '1 à 50 fichiers par lot.');
  const maxBytes = cfg().maxUploadMb * 1024 * 1024, st = getStorage();
  const results: any[] = [];
  for (const f of files) {
    const name = String(f?.name ?? 'photo').split(/[\\/]/).pop()!.replace(/[^\p{L}\p{N}.\- _]/gu, '_').slice(0, 120) || 'photo';
    try {
      const ext = EXT[String(f?.type)];
      if (!ext) throw new Error('format non supporté (JPEG, PNG ou WebP)');
      if (!Number.isFinite(f.size) || f.size < 1 || f.size > maxBytes) throw new Error(`fichier > ${cfg().maxUploadMb} Mo`);
      if (!/^[0-9a-f]{64}$/.test(String(f.sha256))) throw new Error('empreinte manquante');
      let row = await one<{ id: number }>('insert into photos(event_id,filename,ext,sha256) values ($1,$2,$3,$4) on conflict (event_id,sha256) do nothing returning id',
        [e.id, name, ext, f.sha256]);
      if (!row) { // déjà connu : si l'envoi précédent n'a pas abouti, on le reprend ; sinon c'est un doublon
        row = await one<{ id: number }>("select id from photos where event_id=$1 and sha256=$2 and status='uploading'", [e.id, f.sha256]);
        if (!row) throw new Error('doublon (déjà envoyée)');
      }
      results.push({ name, ok: true, id: row.id, upload_url: await st.signedUpload('originals', origPath(e.id, row.id, ext)) });
    } catch (err: any) {
      results.push({ name, ok: false, reason: err.message });
    }
  }
  json(res, 200, { results });
});

/** Étape 2 : analyse d'une photo déjà envoyée (idempotent, relançable). */
route('POST', '/api/events/:id/photos/:pid/process', async ({ req, res, p }) => {
  const { e } = await ownEvent(req, p[0]);
  const ph = await one<any>('select * from photos where id=$1 and event_id=$2', [intParam(p[1]), e.id]);
  if (!ph) throw new HttpError(404, 'Photo introuvable');
  if (ph.status === 'done') return json(res, 200, { ok: true, n_faces: ph.n_faces });
  const st = getStorage();
  if (!(await st.exists('originals', origPath(e.id, ph.id, ph.ext)))) throw new HttpError(409, "Le fichier n'a pas été reçu.");
  await q("update photos set status='pending', error=null where id=$1", [ph.id]);
  try {
    const url = await st.signedDownload('originals', origPath(e.id, ph.id, ph.ext), 300);
    const a = await analyzePhoto(url);
    await st.put('thumbs', thumbPath(e.id, ph.id), Buffer.from(a.thumb_b64, 'base64'), 'image/jpeg');
    await q('delete from faces where photo_id=$1', [ph.id]);
    if (a.faces.length) {
      const vals = a.faces.map((_, i) => `($1,$2,$${i * 3 + 3}::extensions.vector,$${i * 3 + 4}::jsonb,$${i * 3 + 5})`).join(',');
      await q(`insert into faces(photo_id,event_id,embedding,bbox,score) values ${vals}`,
        [ph.id, e.id, ...a.faces.flatMap(f => [`[${f.embedding.join(',')}]`, JSON.stringify(f.bbox), f.score])]);
    }
    await q("update photos set status='done', width=$2, height=$3, n_faces=$4, error=null where id=$1", [ph.id, a.width, a.height, a.faces.length]);
    json(res, 200, { ok: true, n_faces: a.faces.length });
  } catch (err: any) {
    await q("update photos set status='error', error=$2 where id=$1", [ph.id, String(err.message).slice(0, 200)]).catch(() => {});
    throw new HttpError(502, `Analyse échouée : ${String(err.message).slice(0, 120)}`);
  }
});

async function photoOf(eventId: number, pidStr: string) {
  const ph = await one<any>('select * from photos where id=$1 and event_id=$2', [intParam(pidStr), eventId]);
  if (!ph) throw new HttpError(404, 'Photo introuvable');
  return ph;
}

route('GET', '/api/events/:id/photos/:pid/thumb', async ({ req, res, p }) => {
  const { e } = await ownEvent(req, p[0]);
  const ph = await photoOf(e.id, p[1]);
  if (ph.status !== 'done') throw new HttpError(404, 'Miniature en cours de création');
  redirect(res, await getStorage().signedDownload('thumbs', thumbPath(e.id, ph.id), 600), 300);
});

route('DELETE', '/api/events/:id/photos/:pid', async ({ req, res, p }) => {
  const { e } = await ownEvent(req, p[0]);
  const ph = await photoOf(e.id, p[1]);
  const st = getStorage();
  await st.remove('originals', [origPath(e.id, ph.id, ph.ext)]);
  await st.remove('thumbs', [thumbPath(e.id, ph.id)]);
  await q('delete from photos where id=$1', [ph.id]);
  json(res, 200, { ok: true });
});

route('POST', '/api/events/:id/photos/:pid/restore', async ({ req, res, p }) => {
  const { e } = await ownEvent(req, p[0]);
  await q('update photos set hidden=false where id=$1 and event_id=$2', [intParam(p[1]), e.id]);
  json(res, 200, { ok: true });
});

// ───────── côté participant
async function publicEvent(token: string) {
  const e = await one<any>('select id,name,event_date,access_code,photographer_id,extract(epoch from expires_at)::float8 expires_ts from events where token=$1 and expires_at>now()', [token]);
  if (!e) throw new HttpError(404, 'Événement introuvable ou expiré');
  return e;
}

async function checkCode(e: any, code: unknown, req: IncomingMessage) {
  if (!e.access_code) return;
  await rateLimit(`code:${clientIp(req)}:${e.id}`, 10, 600);
  const a = Buffer.from(String(code ?? '').trim().toLowerCase()), b = Buffer.from(String(e.access_code).toLowerCase());
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(403, "Code d'accès incorrect.");
}

route('GET', '/api/public/events/:token', async ({ res, p }) => {
  const e = await publicEvent(p[0]);
  const ph = await one<{ name: string }>('select name from photographers where id=$1', [e.photographer_id]);
  const n = await one<{ c: number }>("select count(*)::int c from photos where event_id=$1 and status='done'", [e.id]);
  json(res, 200, { name: e.name, event_date: e.event_date, needs_code: !!e.access_code, photographer: ph?.name ?? '', photos: n?.c ?? 0, expires_at: Number(e.expires_ts) });
});

const SELFIE_MSG: Record<string, string> = {
  no_face: 'Aucun visage détecté. Placez votre visage de face, bien éclairé.',
  multiple_faces: 'Plusieurs visages détectés. Envoyez un selfie où vous êtes seul(e).',
  low_quality: 'Visage trop petit ou flou. Rapprochez-vous et reprenez la photo.',
  bad_image: 'Image illisible.',
};

route('POST', '/api/public/events/:token/search', async ({ req, res, p }) => {
  const e = await publicEvent(p[0]);
  const b = await readBody(req, 4 * 1024 * 1024);
  await checkCode(e, b.code, req);
  if (b.consent !== true && b.consent !== 'true') throw new HttpError(400, 'Votre consentement est nécessaire pour comparer votre visage.');
  const selfies: string[] = Array.isArray(b.selfies) ? b.selfies : [];
  if (selfies.length < 1 || selfies.length > 3 || selfies.some(s => typeof s !== 'string' || s.length > 1_500_000)) throw new HttpError(400, 'Envoyez entre 1 et 3 selfies.');
  await rateLimit(`search:${clientIp(req)}:${e.id}`, 20, 600);
  const vecs: string[] = [];
  for (const s of selfies) { // les selfies ne sont jamais stockés : ils servent à calculer une empreinte, puis disparaissent
    try { vecs.push(`[${(await selfieEmbedding(s)).join(',')}]`); }
    catch (err) { if (err instanceof SelfieError) throw new HttpError(422, SELFIE_MSG[err.code] ?? SELFIE_MSG.bad_image); throw err; }
  }
  const rows = (await q<{ photo_id: number; sim: number }>(
    `select f.photo_id, max(1 - (f.embedding OPERATOR(extensions.<=>) qv.v))::float8 as sim
       from faces f join photos p on p.id = f.photo_id
       cross join unnest($2::extensions.vector[]) as qv(v)
      where f.event_id=$1 and p.hidden=false and p.status='done'
      group by f.photo_id
     having max(1 - (f.embedding OPERATOR(extensions.<=>) qv.v)) >= $3
      order by f.photo_id`,
    [e.id, `{${vecs.map(v => `"${v}"`).join(',')}}`, cfg().threshold])).rows;
  const ids = rows.map(r => r.photo_id);
  const ticket = randomBytes(24).toString('base64url');
  await q("insert into tickets(token,event_id,photo_ids,expires_at) values ($1,$2,$3::int[], now() + ($4::int * interval '1 hour'))", [ticket, e.id, ids, cfg().ticketTtlHours]);
  await q('update events set searches=searches+1 where id=$1', [e.id]);
  const names = ids.length ? (await q('select id,filename from photos where id = any($1::int[])', [ids])).rows : [];
  const nameOf = new Map(names.map((r: any) => [r.id, r.filename]));
  json(res, 200, { ticket, ttl_hours: cfg().ticketTtlHours,
    photos: rows.map(r => ({ id: r.photo_id, filename: nameOf.get(r.photo_id) ?? '', confidence: Math.round(r.sim * 1000) / 1000 })) });
});

async function allowedIds(eventId: number, ticket: unknown): Promise<Set<number>> {
  const t = await one<{ photo_ids: number[] }>('select photo_ids from tickets where token=$1 and event_id=$2 and expires_at>now()', [String(ticket ?? ''), eventId]);
  if (!t) throw new HttpError(403, 'Session expirée : relancez la recherche avec votre selfie.');
  return new Set(t.photo_ids);
}

async function publicPhoto(e: any, pidStr: string, ticket: unknown) {
  const pid = intParam(pidStr);
  if (!(await allowedIds(e.id, ticket)).has(pid)) throw new HttpError(404, 'Photo introuvable');
  const ph = await one<any>("select * from photos where id=$1 and event_id=$2 and hidden=false and status='done'", [pid, e.id]);
  if (!ph) throw new HttpError(404, 'Photo introuvable');
  return ph;
}

route('GET', '/api/public/events/:token/photos/:pid/thumb', async ({ res, p, query }) => {
  const e = await publicEvent(p[0]);
  const ph = await publicPhoto(e, p[1], query.get('t'));
  redirect(res, await getStorage().signedDownload('thumbs', thumbPath(e.id, ph.id), 600), 300);
});

route('GET', '/api/public/events/:token/photos/:pid/download', async ({ res, p, query }) => {
  const e = await publicEvent(p[0]);
  const ph = await publicPhoto(e, p[1], query.get('t'));
  redirect(res, await getStorage().signedDownload('originals', origPath(e.id, ph.id, ph.ext), 120, ph.filename));
});

route('POST', '/api/public/events/:token/photos/:pid/report', async ({ req, res, p }) => {
  const e = await publicEvent(p[0]);
  const b = await readBody(req);
  const ph = await publicPhoto(e, p[1], b.t);
  await q('update photos set hidden=true where id=$1', [ph.id]); // retirée immédiatement de toutes les recherches
  json(res, 200, { ok: true });
});

/** ZIP généré en flux (pas de limite de 4,5 Mo : la réponse est envoyée au fil de l'eau). */
route('POST', '/api/public/events/:token/download', async ({ req, res, p }) => {
  const e = await publicEvent(p[0]);
  const b = await readBody(req);
  const allowed = await allowedIds(e.id, b.t);
  const wanted = (b.ids ? String(b.ids).split(',').map(Number) : [...allowed]).filter(i => allowed.has(i)).slice(0, cfg().maxZipPhotos);
  if (!wanted.length) throw new HttpError(400, 'Aucune photo sélectionnée');
  const photos = (await q("select * from photos where event_id=$1 and hidden=false and status='done' and id = any($2::int[]) order by id", [e.id, wanted])).rows;
  const st = getStorage();
  const base = e.name.replace(/[^\w-]+/g, '_').slice(0, 40) || 'photos';
  res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${base}_mes_photos.zip"`, 'cache-control': 'no-store' });
  let blocked = false;
  const zip = new Zip((err, chunk, final) => {
    if (err) { res.destroy(err); return; }
    if (!res.write(chunk)) blocked = true;
    if (final) res.end();
  });
  const used = new Set<string>();
  try {
    for (const ph of photos) {
      const url = await st.signedDownload('originals', origPath(e.id, ph.id, ph.ext), 300);
      const r = await fetch(url);
      if (!r.ok || !r.body) throw new Error(`stockage ${r.status}`);
      let name = ph.filename as string;
      if (used.has(name)) name = `${ph.id}_${name}`;
      used.add(name);
      const entry = new ZipPassThrough(name);
      zip.add(entry);
      for await (const chunk of r.body as any) {
        entry.push(chunk as Uint8Array, false);
        if (blocked) { await once(res, 'drain'); blocked = false; }
      }
      entry.push(new Uint8Array(0), true);
    }
    zip.end();
  } catch (err) { console.error('zip', err); res.destroy(err as Error); }
});

// ───────── tâche planifiée (Vercel Cron) : purge des événements expirés et des données périmées
route('GET', '/api/cron/purge', async ({ req, res }) => {
  const secret = cfg().cronSecret;
  const given = Buffer.from(String(req.headers.authorization ?? '')), want = Buffer.from(`Bearer ${secret}`);
  if (!secret || given.length !== want.length || !timingSafeEqual(given, want)) throw new HttpError(401, 'Non autorisé');
  const st = getStorage();
  let events = 0;
  for (const r of (await q('select id from events where expires_at < now()')).rows) { await purgeEvent(r.id); events++; }
  const stale = (await q("select id,event_id,ext from photos where status='uploading' and created_at < now() - interval '2 hours'")).rows;
  for (const s of stale) { await st.remove('originals', [origPath(s.event_id, s.id, s.ext)]).catch(() => {}); await q('delete from photos where id=$1', [s.id]); }
  await q('delete from tickets where expires_at < now()');
  await q("delete from rate_hits where at < now() - interval '1 day'");
  json(res, 200, { events_purged: events, stale_uploads: stale.length });
});

route('GET', '/api/health', async ({ res }) => json(res, 200, { ok: true }));

// ───────── point d'entrée
export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (m) return await r.fn({ req, res, p: m.slice(1).map(decodeURIComponent), query: url.searchParams });
    }
    throw new HttpError(404, 'Route inconnue');
  } catch (err: any) {
    if (res.headersSent) return;
    if (err instanceof HttpError) return json(res, err.status, { detail: err.message });
    console.error(err);
    json(res, 500, { detail: 'Erreur serveur' });
  }
}

export type { User };

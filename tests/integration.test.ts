/**
 * Test d'intégration : vrai service facial Python + vrai Postgres/pgvector (PGlite) + stockage simulé en HTTP.
 * Seuls Supabase Storage et PostgREST sont simulés ; tout le reste (SQL, vecteurs, API, flux ZIP) est réel.
 */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { unzipSync } from 'fflate';

const PY = process.env.FACE_PYTHON ?? '/home/claude/facemeet/.venv/bin/python';
const FACE_PORT = 8791, STORE_PORT = 8792;
const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));

process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret-123';
process.env.CRON_SECRET = 'cron-secret';
process.env.FACE_SERVICE_URL = `http://127.0.0.1:${FACE_PORT}`;
process.env.FACE_SERVICE_KEY = 'face-service-key-1234567890';

let faceProc: ChildProcess, storeSrv: Server, apiSrv: Server, pglite: PGlite, base = '';
const objects = new Map<string, { data: Buffer; type: string }>();

// ───────── stockage simulé (même contrat que Supabase Storage : PUT multipart avec champ '' + GET signé)
const fakeStorage = {
  async signedUpload(b: string, p: string) { return `http://127.0.0.1:${STORE_PORT}/up/${b}/${p}?token=t`; },
  async signedDownload(b: string, p: string, _ttl: number, name?: string) { return `http://127.0.0.1:${STORE_PORT}/dl/${b}/${p}${name ? `?download=${encodeURIComponent(name)}` : ''}`; },
  async put(b: string, p: string, data: Buffer, type: string) { objects.set(`${b}/${p}`, { data, type }); },
  async exists(b: string, p: string) { return objects.has(`${b}/${p}`); },
  async remove(b: string, ps: string[]) { ps.forEach(p => objects.delete(`${b}/${p}`)); },
  async removePrefix(b: string, prefix: string) { for (const k of [...objects.keys()]) if (k.startsWith(`${b}/${prefix}/`)) objects.delete(k); },
};

before(async () => {
  // Postgres + pgvector
  pglite = new PGlite({ extensions: { vector } });
  await pglite.exec(`create schema extensions; create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);`);
  await pglite.exec(readFileSync(new URL('../supabase/migrations/0001_init.sql', import.meta.url), 'utf8'));
  const { setDb } = await import('../server/db.js');
  setDb({ query: async (sql, params) => { const r = await pglite.query(sql, params as any[]); return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length }; } });
  const { setStorage } = await import('../server/storage.js');
  setStorage(fakeStorage);

  // stockage HTTP simulé
  storeSrv = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x'); const [, kind, ...rest] = u.pathname.split('/'); const key = rest.join('/');
    if (kind === 'up' && req.method === 'PUT') {
      const fd = await new Request('http://x', { method: 'PUT', headers: req.headers as any, body: req as any, duplex: 'half' } as any).formData();
      const f = fd.get('') as File; // exactement comme storage-js : le fichier est dans le champ nommé ''
      objects.set(key, { data: Buffer.from(await f.arrayBuffer()), type: f.type });
      res.writeHead(200).end('{}');
    } else if (kind === 'dl' && objects.has(key)) {
      const o = objects.get(key)!; res.writeHead(200, { 'content-type': o.type, 'content-length': o.data.length }).end(o.data);
    } else res.writeHead(404).end();
  }).listen(STORE_PORT);

  // service facial Python réel
  faceProc = spawn(PY, ['-m', 'uvicorn', 'main:app', '--port', String(FACE_PORT)], {
    cwd: new URL('../face-service/', import.meta.url).pathname,
    env: { ...process.env, ALLOWED_HOSTS: '127.0.0.1', ALLOW_HTTP: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 180; i++) {
    try { const r = await fetch(`http://127.0.0.1:${FACE_PORT}/healthz`); if ((await r.json() as any).model_loaded) break; } catch { /* démarrage */ }
    await new Promise(r => setTimeout(r, 1000));
    assert.ok(i < 179, 'le service facial ne démarre pas');
  }

  const { handle } = await import('../server/app.js');
  apiSrv = createServer((req, res) => { handle(req, res); }).listen(0);
  base = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;
});

after(async () => { faceProc?.kill(); storeSrv?.close(); apiSrv?.close(); await pglite?.close(); });

// ───────── petit client HTTP avec cookie
let cookie = '';
async function api(path: string, init: any = {}, jar = true) {
  const headers: Record<string, string> = { ...(init.json ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) };
  if (jar && cookie) headers.cookie = cookie;
  const r = await fetch(base + path, { method: init.method ?? (init.json ? 'POST' : 'GET'), headers, body: init.json ? JSON.stringify(init.json) : init.body, redirect: 'manual' });
  const sc = r.headers.get('set-cookie'); if (jar && sc && sc.includes('fm_session=') && !sc.includes('Max-Age=0')) cookie = sc.split(';')[0];
  return r;
}
const b64 = (f: string) => fx(f).toString('base64');
const sha = async (b: Buffer) => Buffer.from(await crypto.subtle.digest('SHA-256', new Uint8Array(b))).toString('hex');

async function uploadAndProcess(eid: number, files: { name: string; buf: Buffer; type?: string }[]) {
  const meta = await Promise.all(files.map(async f => ({ name: f.name, size: f.buf.length, type: f.type ?? 'image/jpeg', sha256: await sha(f.buf) })));
  const { results } = await (await api(`/api/events/${eid}/uploads`, { json: { files: meta } })).json() as any;
  for (const [i, r] of results.entries()) {
    if (!r.ok) continue;
    const fd = new FormData(); fd.append('cacheControl', '3600'); fd.append('', new Blob([new Uint8Array(files[i].buf)], { type: 'image/jpeg' }), files[i].name);
    assert.equal((await fetch(r.upload_url, { method: 'PUT', body: fd, headers: { 'x-upsert': 'false' } })).status, 200);
    const p = await api(`/api/events/${eid}/photos/${r.id}/process`, { method: 'POST' });
    assert.equal(p.status, 200, await p.clone().text());
  }
  return results as any[];
}

// ───────── scénario complet
let eid = 0, token = '', ticket = '', groupId = 0, otherId = 0;

test('photographe : inscription, événement, upload direct, indexation', async () => {
  assert.equal((await api('/api/me')).status, 401);
  assert.equal((await api('/api/auth/register', { json: { email: 'p@ex.fr', password: 'motdepasse1', name: 'Studio Test' } })).status, 200);
  assert.equal(((await (await api('/api/me')).json()) as any).name, 'Studio Test');
  assert.equal((await api('/api/auth/register', { json: { email: 'p@ex.fr', password: 'motdepasse1' } })).status, 409);

  const ev = await (await api('/api/events', { json: { name: 'Gala <b>2026</b>', access_code: 'CODE42', retention_days: 7 } })).json() as any;
  eid = ev.id; token = ev.token;
  assert.ok(ev.expires_at > Date.now() / 1000);

  const results = await uploadAndProcess(eid, [
    { name: 'groupe.jpg', buf: fx('groupe.jpg') }, { name: 'sans_elle.jpg', buf: fx('sans_elle.jpg') }, { name: 'vide.jpg', buf: fx('vide.jpg') },
    { name: 'anim.gif', buf: Buffer.from('GIF89a'), type: 'image/gif' },
  ]);
  assert.deepEqual(results.map(r => r.ok), [true, true, true, false]);
  assert.match(results[3].reason, /format/);

  const dup = (await (await api(`/api/events/${eid}/uploads`, { json: { files: [{ name: 'copie.jpg', size: fx('groupe.jpg').length, type: 'image/jpeg', sha256: await sha(fx('groupe.jpg')) }] } })).json() as any).results[0];
  assert.equal(dup.ok, false); assert.match(dup.reason, /doublon/);

  const st = await (await api(`/api/events/${eid}`)).json() as any;
  assert.equal(st.photos, 3); assert.equal(st.done, 3); assert.equal(st.errors, 0); assert.ok(st.faces >= 6, `visages: ${st.faces}`);
  const list = await (await api(`/api/events/${eid}/photos`)).json() as any[];
  groupId = list.find(p => p.filename === 'groupe.jpg').id; otherId = list.find(p => p.filename === 'sans_elle.jpg').id;
  assert.equal(list.find(p => p.filename === 'vide.jpg').n_faces, 0);
  assert.ok(objects.has(`thumbs/${eid}/${groupId}.jpg`), 'miniature créée');
  // miniature côté photographe : redirection vers URL signée
  const t = await api(`/api/events/${eid}/photos/${groupId}/thumb`);
  assert.equal(t.status, 302); assert.match(t.headers.get('location')!, /\/dl\/thumbs\//);
});

test('participant : code, consentement, qualité du selfie', async () => {
  const info = await (await api(`/api/public/events/${token}`, {}, false)).json() as any;
  assert.equal(info.needs_code, true); assert.equal(info.photos, 3); assert.equal(info.photographer, 'Studio Test');
  const search = (body: any) => api(`/api/public/events/${token}/search`, { json: body }, false);
  assert.equal((await search({ consent: true, code: 'mauvais', selfies: [b64('selfie.jpg')] })).status, 403);
  assert.equal((await search({ consent: false, code: 'CODE42', selfies: [b64('selfie.jpg')] })).status, 400);
  assert.equal((await search({ consent: true, code: 'CODE42', selfies: [] })).status, 400);
  const noFace = await search({ consent: true, code: 'CODE42', selfies: [b64('vide.jpg')] });
  assert.equal(noFace.status, 422); assert.match(((await noFace.json()) as any).detail, /Aucun visage/);
  const many = await search({ consent: true, code: 'CODE42', selfies: [b64('groupe.jpg')] });
  assert.equal(many.status, 422); assert.match(((await many.json()) as any).detail, /Plusieurs visages/);
  assert.equal((await api('/api/public/events/inconnu', {}, false)).status, 404);
});

test('participant : recherche par selfie, miniatures, téléchargement, ZIP', async () => {
  const r = await api(`/api/public/events/${token}/search`, { json: { consent: true, code: 'code42', selfies: [b64('selfie.jpg')] } }, false);
  assert.equal(r.status, 200, await r.clone().text());
  const out = await r.json() as any;
  assert.deepEqual(out.photos.map((p: any) => p.filename), ['groupe.jpg'], 'trouve la photo où la personne figure, pas celle où elle est masquée');
  assert.ok(out.photos[0].confidence > 0.5);
  ticket = out.ticket;

  const thumb = await api(`/api/public/events/${token}/photos/${groupId}/thumb?t=${ticket}`, {}, false);
  assert.equal(thumb.status, 302);
  const img = await fetch(thumb.headers.get('location')!); assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal((await api(`/api/public/events/${token}/photos/${groupId}/thumb?t=faux`, {}, false)).status, 403);
  assert.equal((await api(`/api/public/events/${token}/photos/${otherId}/thumb?t=${ticket}`, {}, false)).status, 404, 'photo hors ticket');
  assert.equal((await api(`/api/public/events/autre/photos/${groupId}/thumb?t=${ticket}`, {}, false)).status, 404);

  const dl = await api(`/api/public/events/${token}/photos/${groupId}/download?t=${ticket}`, {}, false);
  assert.equal(dl.status, 302); assert.match(dl.headers.get('location')!, /download=groupe\.jpg/);
  const orig = Buffer.from(await (await fetch(dl.headers.get('location')!)).arrayBuffer());
  assert.ok(orig.equals(fx('groupe.jpg')), "l'original est restitué à l'identique");

  // ZIP en flux, via un formulaire HTML classique (urlencoded) ; photo non autorisée filtrée
  const z = await api(`/api/public/events/${token}/download`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `t=${ticket}&ids=${groupId},${otherId}` }, false);
  assert.equal(z.status, 200); assert.equal(z.headers.get('content-type'), 'application/zip');
  const files = unzipSync(new Uint8Array(await z.arrayBuffer()));
  assert.deepEqual(Object.keys(files), ['groupe.jpg']);
  assert.ok(Buffer.from(files['groupe.jpg']).equals(fx('groupe.jpg')));
});

test('signalement, rétablissement, isolation, limites de débit', async () => {
  const rep = await api(`/api/public/events/${token}/photos/${groupId}/report`, { json: { t: ticket } }, false);
  assert.equal(rep.status, 200);
  const q = () => api(`/api/public/events/${token}/search`, { json: { consent: true, code: 'CODE42', selfies: [b64('selfie.jpg')] } }, false).then(r => r.json() as any);
  assert.deepEqual((await q()).photos, [], 'photo signalée exclue immédiatement');
  assert.equal(((await (await api(`/api/events/${eid}`)).json()) as any).reported, 1);
  await api(`/api/events/${eid}/photos/${groupId}/restore`, { method: 'POST' });
  assert.equal((await q()).photos.length, 1);

  // un autre photographe ne voit rien
  const mine = cookie; cookie = '';
  await api('/api/auth/register', { json: { email: 'autre@ex.fr', password: 'motdepasse2' } });
  assert.equal((await api(`/api/events/${eid}`)).status, 404);
  assert.equal((await api(`/api/events/${eid}`, { method: 'DELETE' })).status, 404);
  assert.equal((await api(`/api/events/${eid}/photos/${groupId}/thumb`)).status, 404);
  cookie = '';
  assert.equal((await api('/api/events')).status, 401);
  cookie = 'fm_session=forge.forge'; assert.equal((await api('/api/me')).status, 401);
  cookie = mine;

  // anti-bruteforce du code d'accès
  const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await api(`/api/public/events/${token}/search`, { json: { consent: true, code: 'x' + i, selfies: ['x'] } }, false)).status);
  assert.ok(codes.includes(429), `statuts: ${codes}`);
});

test("service facial : clé obligatoire et anti-SSRF", async () => {
  const call = (headers: any, url: string) => fetch(`http://127.0.0.1:${FACE_PORT}/v1/photo`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ image_url: url }) });
  assert.equal((await call({}, 'http://127.0.0.1/x')).status, 401);
  assert.equal((await call({ 'x-service-key': 'face-service-key-1234567890' }, 'http://169.254.169.254/latest/meta-data')).status, 400);
  assert.equal((await call({ 'x-service-key': 'face-service-key-1234567890' }, 'file:///etc/passwd')).status, 400);
});

test('purge planifiée : événements expirés supprimés (base + fichiers)', async () => {
  const { q } = await import('../server/db.js');
  assert.equal((await api('/api/cron/purge', {}, false)).status, 401);
  await q("update events set expires_at = now() - interval '1 minute' where id=$1", [eid]);
  assert.equal((await api(`/api/public/events/${token}`, {}, false)).status, 404, "événement expiré inaccessible dès l'expiration");
  const r = await api('/api/cron/purge', { headers: { authorization: 'Bearer cron-secret' } }, false);
  assert.equal(r.status, 200); assert.equal(((await r.json()) as any).events_purged, 1);
  assert.equal([...objects.keys()].filter(k => k.includes(`/${eid}/`)).length, 0, 'fichiers supprimés');
  assert.equal(((await q('select count(*)::int c from faces where event_id=$1', [eid])).rows[0] as any).c, 0, 'empreintes faciales supprimées');
});

import { cfg } from './config.js';

export interface FaceResult { embedding: number[]; bbox: number[]; score: number }
export interface PhotoAnalysis { width: number; height: number; thumb_b64: string; faces: FaceResult[] }
export class SelfieError extends Error { constructor(public code: string) { super(code); } }

async function call(path: string, body: unknown, timeoutMs: number) {
  const c = cfg();
  if (!c.faceServiceUrl || !c.faceServiceKey) throw new Error('FACE_SERVICE_URL / FACE_SERVICE_KEY manquants');
  return fetch(c.faceServiceUrl + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-service-key': c.faceServiceKey },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Le service télécharge lui-même l'image via une URL signée : aucune photo ne transite par Vercel. */
export async function analyzePhoto(imageUrl: string): Promise<PhotoAnalysis> {
  const r = await call('/v1/photo', { image_url: imageUrl }, 55_000);
  if (!r.ok) throw new Error(`service facial ${r.status}: ${(await r.text()).slice(0, 150)}`);
  return r.json() as Promise<PhotoAnalysis>;
}

export async function selfieEmbedding(imageB64: string): Promise<number[]> {
  const r = await call('/v1/selfie', { image_b64: imageB64 }, 30_000);
  if (r.status === 422) throw new SelfieError(((await r.json()) as any).code ?? 'bad_image');
  if (!r.ok) throw new Error(`service facial ${r.status}`);
  return ((await r.json()) as any).embedding;
}

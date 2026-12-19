import { createClient } from '@supabase/supabase-js';
import { cfg } from './config.js';

export interface Storage {
  /** URL (avec jeton) vers laquelle le navigateur envoie directement le fichier par PUT. */
  signedUpload(bucket: string, path: string): Promise<string>;
  signedDownload(bucket: string, path: string, ttlSeconds: number, downloadName?: string): Promise<string>;
  put(bucket: string, path: string, data: Buffer, contentType: string): Promise<void>;
  exists(bucket: string, path: string): Promise<boolean>;
  remove(bucket: string, paths: string[]): Promise<void>;
  removePrefix(bucket: string, prefix: string): Promise<void>;
}

let storage: Storage | null = null;
export const setStorage = (s: Storage) => { storage = s; };

export function getStorage(): Storage {
  if (storage) return storage;
  const c = cfg();
  if (!c.supabaseUrl || !c.serviceKey) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY manquants');
  const sb = createClient(c.supabaseUrl, c.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const must = <T>(r: { data: T | null; error: any }): T => { if (r.error || r.data == null) throw new Error(r.error?.message ?? 'storage error'); return r.data; };
  storage = {
    async signedUpload(bucket, path) {
      return must(await sb.storage.from(bucket).createSignedUploadUrl(path)).signedUrl;
    },
    async signedDownload(bucket, path, ttl, downloadName) {
      return must(await sb.storage.from(bucket).createSignedUrl(path, ttl, downloadName ? { download: downloadName } : undefined)).signedUrl;
    },
    async put(bucket, path, data, contentType) {
      const { error } = await sb.storage.from(bucket).upload(path, data, { contentType, upsert: true });
      if (error) throw new Error(error.message);
    },
    async exists(bucket, path) {
      const r = await sb.storage.from(bucket).exists(path).catch(() => ({ data: false }));
      return !!(r as any).data;
    },
    async remove(bucket, paths) {
      if (paths.length) { const { error } = await sb.storage.from(bucket).remove(paths); if (error) throw new Error(error.message); }
    },
    async removePrefix(bucket, prefix) {
      for (let i = 0; i < 100; i++) { // boucle bornée : 100 × 1000 fichiers
        const { data, error } = await sb.storage.from(bucket).list(prefix, { limit: 1000 });
        if (error) throw new Error(error.message);
        if (!data?.length) return;
        await this.remove(bucket, data.map(f => `${prefix}/${f.name}`));
      }
    },
  };
  return storage;
}

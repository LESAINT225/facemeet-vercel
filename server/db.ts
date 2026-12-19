import pg from 'pg';
import { cfg } from './config.js';

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
}

let db: Db | null = null;
export const setDb = (d: Db) => { db = d; };

export function getDb(): Db {
  if (!db) {
    const url = cfg().databaseUrl;
    if (!url) throw new Error('DATABASE_URL manquant');
    // Pooler Supabase (mode transaction, port 6543) : petite taille de pool par instance serverless.
    const pool = new pg.Pool({ connectionString: url, max: 3, idleTimeoutMillis: 10_000,
      ssl: process.env.DATABASE_SSL === '0' ? false : { rejectUnauthorized: false } });
    db = { query: async (sql, params) => { const r = await pool.query(sql, params as any[]); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; } };
  }
  return db;
}
export const q = <T = any>(sql: string, params: unknown[] = []) => getDb().query<T>(sql, params);
export const one = async <T = any>(sql: string, params: unknown[] = []) => (await q<T>(sql, params)).rows[0] as T | undefined;

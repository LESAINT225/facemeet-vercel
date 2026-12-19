/** Configuration lue paresseusement (les tests définissent l'environnement avant le premier appel). */
export const cfg = () => ({
  databaseUrl: process.env.DATABASE_URL ?? '',
  supabaseUrl: process.env.SUPABASE_URL ?? '',
  serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
  faceServiceUrl: (process.env.FACE_SERVICE_URL ?? '').replace(/\/$/, ''),
  faceServiceKey: process.env.FACE_SERVICE_KEY ?? '',
  sessionSecret: process.env.SESSION_SECRET ?? '',
  cronSecret: process.env.CRON_SECRET ?? '',
  threshold: Number(process.env.MATCH_THRESHOLD ?? 0.4),
  allowRegister: (process.env.ALLOW_REGISTER ?? '1') === '1',
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB ?? 40),
  defaultRetentionDays: Number(process.env.RETENTION_DAYS ?? 30),
  ticketTtlHours: 6,
  maxZipPhotos: Number(process.env.MAX_ZIP_PHOTOS ?? 150),
});

export function requireSecret(): string {
  const s = cfg().sessionSecret;
  if (s.length < 32) throw new Error('SESSION_SECRET (32 caractères minimum) est obligatoire');
  return s;
}

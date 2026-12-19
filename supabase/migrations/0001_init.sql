-- FaceMeet : schéma Supabase (Postgres + pgvector).
-- À exécuter dans Supabase → SQL Editor, ou via `supabase db push`.
-- Toutes les tables ont RLS activée SANS policy : l'API REST publique (clé anon) ne peut rien lire.
-- Seul le backend Vercel y accède, via la connexion Postgres directe (DATABASE_URL).

create extension if not exists vector with schema extensions;

create table if not exists photographers (
  id          int generated always as identity primary key,
  email       text not null unique,
  name        text not null,
  pw_hash     text not null,
  created_at  timestamptz not null default now()
);

create table if not exists events (
  id               int generated always as identity primary key,
  photographer_id  int not null references photographers(id) on delete cascade,
  name             text not null,
  event_date       text,
  token            text not null unique,
  access_code      text,
  retention_days   int not null,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  searches         int not null default 0
);

create table if not exists photos (
  id          int generated always as identity primary key,
  event_id    int not null references events(id) on delete cascade,
  filename    text not null,
  ext         text not null,
  sha256      text not null,
  status      text not null default 'uploading' check (status in ('uploading','pending','done','error')),
  error       text,
  width       int,
  height      int,
  n_faces     int not null default 0,
  hidden      boolean not null default false,   -- signalée par un participant : exclue des recherches
  created_at  timestamptz not null default now(),
  unique (event_id, sha256)
);
create index if not exists photos_event_idx on photos(event_id);

create table if not exists faces (
  id         int generated always as identity primary key,
  photo_id   int not null references photos(id) on delete cascade,
  event_id   int not null,
  embedding  extensions.vector(512) not null,
  bbox       jsonb,
  score      real
);
create index if not exists faces_event_idx on faces(event_id);
create index if not exists faces_photo_idx on faces(photo_id);

-- droit temporaire de voir/télécharger une liste de photos (aucune donnée biométrique)
create table if not exists tickets (
  token       text primary key,
  event_id    int not null references events(id) on delete cascade,
  photo_ids   int[] not null,
  expires_at  timestamptz not null
);

create table if not exists rate_hits (
  key  text not null,
  at   timestamptz not null default now()
);
create index if not exists rate_hits_idx on rate_hits(key, at);

alter table photographers enable row level security;
alter table events        enable row level security;
alter table photos        enable row level security;
alter table faces         enable row level security;
alter table tickets       enable row level security;
alter table rate_hits     enable row level security;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema public from anon, authenticated;
  end if;
end $$;

-- Buckets privés : on n'y accède que par URL signée.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('originals', 'originals', false, 52428800, array['image/jpeg','image/png','image/webp']),
       ('thumbs',    'thumbs',    false, 5242880,  array['image/jpeg'])
on conflict (id) do nothing;

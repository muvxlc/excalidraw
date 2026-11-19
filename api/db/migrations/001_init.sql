create table if not exists admins (
  uid text primary key,
  role text not null default 'admin',
  created_at timestamptz not null default now()
);

create table if not exists audit (
  id bigserial primary key,
  actor text not null,
  target text not null,
  action text not null,
  at timestamptz not null default now()
);

create table if not exists documents (
  id text primary key,
  owner_uid text not null,
  title text not null,
  revision integer not null default 0,
  updated_at bigint not null,
  scene jsonb not null,
  asset_refs jsonb not null default '[]'::jsonb
);

create index if not exists documents_owner_idx on documents (owner_uid);

create table if not exists room_scenes (
  room_id text primary key,
  scene_version integer not null,
  iv bytea not null,
  ciphertext bytea not null,
  page_setup jsonb,
  updated_at bigint not null
);

create table if not exists room_files (
  id text primary key,
  room_id text not null,
  bucket_key text not null unique,
  mime text,
  size bigint,
  created_at timestamptz not null default now()
);

create index if not exists room_files_room_idx on room_files (room_id);

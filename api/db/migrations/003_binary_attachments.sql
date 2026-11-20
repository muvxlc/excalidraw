-- Legacy room_files holds object-store metadata only. Do not import or rewrite it.
alter table room_scenes add column revision integer not null default 0;
alter table room_scenes add column file_ids text[] not null default '{}';

-- A scope can exist before its scene. Anonymous scopes have no owner.
create table attachment_resources (
  kind text not null check (kind in ('document', 'room', 'share')),
  owner_uid text not null,
  resource_id text not null,
  reserved_until timestamptz,
  share_iv bytea,
  share_ciphertext bytea,
  primary key (kind, owner_uid, resource_id),
  check ((kind = 'document') = (owner_uid <> '')),
  check (kind = 'share' or (reserved_until is null and share_iv is null)),
  check ((share_iv is null) = (share_ciphertext is null)),
  check (share_iv is null or reserved_until is null)
);

create table attachments (
  kind text not null,
  owner_uid text not null,
  resource_id text not null,
  file_id text not null,
  payload bytea not null,
  byte_size integer generated always as (octet_length(payload)) stored,
  expires_at timestamptz not null default (statement_timestamp() + interval '24 hours'),
  primary key (kind, owner_uid, resource_id, file_id),
  foreign key (kind, owner_uid, resource_id)
    references attachment_resources (kind, owner_uid, resource_id),
  check (byte_size between 1 and 5242880)
);
create index attachments_expiry_idx on attachments (expires_at)
  where expires_at <> 'infinity'::timestamptz;
create index attachment_resources_share_reservation_idx
  on attachment_resources (reserved_until) where reserved_until is not null;

-- The current publication has real foreign keys; previously referenced payloads
-- keep an infinite expiry so removing a ref does not destroy rollback data.
create table attachment_refs (
  kind text not null,
  owner_uid text not null,
  resource_id text not null,
  file_id text not null,
  primary key (kind, owner_uid, resource_id, file_id),
  foreign key (kind, owner_uid, resource_id, file_id)
    references attachments (kind, owner_uid, resource_id, file_id)
);

create table scene_receipts (
  kind text not null,
  owner_uid text not null,
  resource_id text not null,
  fingerprint bytea not null check (octet_length(fingerprint) = 32),
  status integer not null check (status in (200, 201)),
  body jsonb not null,
  primary key (kind, owner_uid, resource_id, fingerprint),
  foreign key (kind, owner_uid, resource_id)
    references attachment_resources (kind, owner_uid, resource_id)
);

-- Short SQL-only write critical section: quota snapshots, publication, and
-- expiry serialize across API processes. No request body is read under this lock.
create table attachment_write_lock (
  singleton boolean primary key check (singleton)
);
insert into attachment_write_lock values (true);

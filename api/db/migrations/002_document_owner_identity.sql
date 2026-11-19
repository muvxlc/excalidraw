alter table documents
  drop constraint documents_pkey,
  add primary key (owner_uid, id);

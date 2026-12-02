-- Encrypted and compressed image/attachment payloads are incompressible; skip TOAST pglz CPU overhead.
alter table attachments alter column payload set storage external;

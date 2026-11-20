import { createHash } from "node:crypto";

import {
  liveAttachment,
  scopeWhere,
  withAttachmentWrite,
} from "./attachmentStorage.ts";

import type { Scope } from "./attachmentStorage.ts";
import type { Pool, PoolClient } from "pg";

type SceneResponse = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

export const missingAttachment = {
  status: 400,
  body: { code: "missing-attachment" },
} as const;

export const validateAttachments = async (
  client: PoolClient,
  scope: Scope,
  ids: readonly string[],
) => {
  if (!ids.length) {
    return true;
  }
  const result = await client.query(
    `select a.file_id from attachments a
     join attachment_resources r using (kind, owner_uid, resource_id)
     where ${scopeWhere} and a.file_id = any($4::text[]) and ${liveAttachment}`,
    [...scope, ids],
  );
  return result.rowCount === ids.length;
};

export const publishAttachments = async (
  client: PoolClient,
  scope: Scope,
  ids: readonly string[],
) => {
  await client.query(
    `delete from attachment_refs
     where ${scopeWhere} and file_id <> all($4::text[])`,
    [...scope, ids],
  );
  if (ids.length) {
    await client.query(
      `insert into attachment_refs (kind, owner_uid, resource_id, file_id)
       select $1, $2, $3, unnest($4::text[]) on conflict do nothing`,
      [...scope, ids],
    );
    await client.query(
      `update attachments set expires_at = 'infinity'
       where ${scopeWhere} and file_id = any($4::text[])
         and expires_at <> 'infinity'`,
      [...scope, ids],
    );
  }
};

export const saveScene = (
  { pool, scope }: { readonly pool: Pool; readonly scope: Scope },
  input: object,
  save: (client: PoolClient) => Promise<SceneResponse>,
): Promise<SceneResponse> => {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(input))
    .digest();
  return withAttachmentWrite(pool, async (client) => {
    const { rows } = await client.query<SceneResponse>(
      `select status, body from scene_receipts
       where ${scopeWhere} and fingerprint = $4`,
      [...scope, fingerprint],
    );
    if (rows[0]) {
      return rows[0];
    }
    const result = await save(client);
    if (result.status === 200 || result.status === 201) {
      await client.query(
        `insert into scene_receipts (kind, owner_uid, resource_id, fingerprint, status, body)
         values ($1, $2, $3, $4, $5, $6)`,
        [...scope, fingerprint, result.status, JSON.stringify(result.body)],
      );
    }
    return result;
  });
};

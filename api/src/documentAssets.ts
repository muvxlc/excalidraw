import {
  attachmentQuotaAllows,
  ensureScope,
  liveAttachment,
  MAX_FILE_BYTES,
  pathId,
  pruneExpired,
  scopeWhere,
  withAttachmentWrite,
} from "./attachmentStorage.ts";

import type { ApiRequest, ApiResponse } from "./app.ts";
import type { Scope } from "./attachmentStorage.ts";
import type { Pool } from "pg";

const missing = {
  status: 404,
  body: { code: "attachment-not-found" },
} as const;
const accepted = { status: 204, body: {} } as const;

export const handleAttachment = async (
  {
    pool,
    scope,
    rawFileId,
  }: {
    readonly pool: Pool;
    readonly scope: Scope;
    readonly rawFileId: string;
  },
  request: ApiRequest,
): Promise<ApiResponse> => {
  const fileId = pathId.safeParse(rawFileId);
  if (!fileId.success) {
    return { status: 400, body: { code: "invalid-attachment-id" } };
  }
  const key = [...scope, fileId.data];
  if (request.method === "GET") {
    const { rows } = await pool.query<{ payload: Buffer }>(
      `select a.payload from attachments a
       join attachment_resources r using (kind, owner_uid, resource_id)
       where ${scopeWhere} and a.file_id = $4 and ${liveAttachment}
         and (kind <> 'share' or (
           r.share_ciphertext is not null and exists (
             select from attachment_refs f
             where (a.kind, a.owner_uid, a.resource_id, a.file_id) =
                   (f.kind, f.owner_uid, f.resource_id, f.file_id)
           )
         ))`,
      key,
    );
    return rows[0] ? { status: 200, body: rows[0].payload } : missing;
  }
  if (request.method !== "PUT") {
    return { status: 405, body: { code: "method-not-allowed" } };
  }
  const payload = request.body;
  if (!Buffer.isBuffer(payload) || !payload.length) {
    return { status: 400, body: { code: "invalid-attachment" } };
  }
  if (payload.length > MAX_FILE_BYTES) {
    return { status: 413, body: { code: "attachment-too-large" } };
  }

  return withAttachmentWrite(pool, async (client) => {
    const existing = await client.query<{ identical: boolean }>(
      `select a.payload = $5 as identical from attachments a
       join attachment_resources r using (kind, owner_uid, resource_id)
       where ${scopeWhere} and a.file_id = $4 and ${liveAttachment}`,
      [...key, payload],
    );
    if (existing.rows[0]) {
      return existing.rows[0].identical
        ? accepted
        : { status: 409, body: { code: "attachment-id-conflict" } };
    }
    if (scope[0] === "share") {
      const { rows } = await client.query<{ published: boolean }>(
        `select share_ciphertext is not null as published
         from attachment_resources where ${scopeWhere}
           and (share_ciphertext is not null or reserved_until > statement_timestamp())`,
        [...scope],
      );
      if (!rows[0]) {
        return missing;
      }
      if (rows[0].published) {
        return { status: 409, body: { code: "share-already-published" } };
      }
    }
    if (!(await attachmentQuotaAllows(client, scope, payload.length))) {
      await pruneExpired(client);
      if (!(await attachmentQuotaAllows(client, scope, payload.length))) {
        return { status: 413, body: { code: "attachment-quota-exceeded" } };
      }
    }
    await ensureScope(client, scope);
    await client.query(
      `insert into attachments (kind, owner_uid, resource_id, file_id, payload)
       values ($1, $2, $3, $4, $5)`,
      [...key, payload],
    );
    return accepted;
  });
};

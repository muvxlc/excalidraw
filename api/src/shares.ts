import { z } from "zod";

import {
  fileIds,
  pathId,
  pruneExpired,
  scopeWhere,
  withAttachmentWrite,
} from "./attachmentStorage.ts";
import { handleAttachment } from "./documentAssets.ts";
import {
  missingAttachment,
  publishAttachments,
  saveScene,
  validateAttachments,
} from "./scenePublication.ts";

import type { ApiRequest, ApiResponse } from "./app.ts";
import type { Scope } from "./attachmentStorage.ts";
import type { Pool } from "pg";

const sharePayload = z.strictObject({
  iv: z.base64().min(1),
  ciphertext: z.base64().min(1),
  fileIds: fileIds.default([]),
});
const notFound = { status: 404, body: { code: "share-not-found" } } as const;
const published = {
  status: 409,
  body: { code: "share-already-published" },
} as const;

export const handleShare = async (
  request: ApiRequest,
  pool: Pool,
): Promise<ApiResponse> => {
  const [, rawId, rawFileId] =
    request.path.match(/^\/shares\/([^/]+)(?:\/files\/([^/]+))?$/) ?? [];
  const id = pathId.safeParse(rawId);
  if (!id.success) {
    return notFound;
  }
  const scope: Scope = ["share", "", id.data];
  if (rawFileId !== undefined) {
    return handleAttachment({ pool, scope, rawFileId }, request);
  }
  if (request.method === "GET") {
    const { rows } = await pool.query<{
      readonly iv: Buffer;
      readonly ciphertext: Buffer;
      readonly file_ids: readonly string[];
    }>(
      `select r.share_iv as iv, r.share_ciphertext as ciphertext,
         array(select f.file_id from attachment_refs f
           where (f.kind, f.owner_uid, f.resource_id) = (r.kind, r.owner_uid, r.resource_id)
           order by f.file_id) as file_ids
       from attachment_resources r where ${scopeWhere} and share_ciphertext is not null`,
      [...scope],
    );
    const row = rows[0];
    return row
      ? {
          status: 200,
          body: {
            iv: row.iv.toString("base64"),
            ciphertext: row.ciphertext.toString("base64"),
            fileIds: row.file_ids,
          },
        }
      : notFound;
  }
  if (request.method === "POST") {
    return withAttachmentWrite(pool, async (client) => {
      await pruneExpired(client);
      await client.query(
        `insert into attachment_resources (kind, owner_uid, resource_id, reserved_until)
         values ($1, $2, $3, statement_timestamp() + interval '24 hours')
         on conflict (kind, owner_uid, resource_id) do update set reserved_until = excluded.reserved_until
         where attachment_resources.share_ciphertext is null
           and attachment_resources.reserved_until <= statement_timestamp()`,
        [...scope],
      );
      // Retrying is harmless both while reserved and after publication.
      return { status: 204, body: {} };
    });
  }
  if (request.method !== "PUT") {
    return { status: 405, body: { code: "method-not-allowed" } };
  }
  const payload = sharePayload.safeParse(request.body);
  if (!payload.success) {
    return { status: 400, body: { code: "invalid-share-payload" } };
  }
  const { iv, ciphertext } = payload.data;
  return saveScene({ pool, scope }, payload.data, async (client) => {
    const { rows } = await client.query<{ published: boolean }>(
      `select share_ciphertext is not null as published from attachment_resources
       where ${scopeWhere}
         and (share_ciphertext is not null or reserved_until > statement_timestamp())`,
      [...scope],
    );
    if (!rows[0]) {
      return notFound;
    }
    if (rows[0].published) {
      return published;
    }
    const ids = [...new Set(payload.data.fileIds)];
    if (!(await validateAttachments(client, scope, ids))) {
      return missingAttachment;
    }
    await publishAttachments(client, scope, ids);
    await client.query(
      `update attachment_resources set share_iv = $4, share_ciphertext = $5,
         reserved_until = null where ${scopeWhere}`,
      [...scope, Buffer.from(iv, "base64"), Buffer.from(ciphertext, "base64")],
    );
    return { status: 201, body: { published: true } };
  });
};

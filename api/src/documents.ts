import { z } from "zod";

import {
  ensureScope,
  MAX_FILES_PER_RESOURCE,
  MAX_REVISION,
  pathId,
  revisionInput,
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

import type { ApiDeps, ApiRequest, ApiResponse } from "./app.ts";
import type { Scope } from "./attachmentStorage.ts";
const assetRef = z.strictObject({
  ownerUid: z.string(),
  documentId: pathId,
  assetId: pathId,
});
const saveInput = z.strictObject({
  title: z
    .string()
    .max(1024)
    .refine((title) => !title.includes("\0")),
  baseRevision: revisionInput,
  scene: z
    .object({ elements: z.array(z.record(z.string(), z.json())) })
    .catchall(z.json()),
  assetRefs: z.array(assetRef).max(MAX_FILES_PER_RESOURCE),
});

type DocumentMetadataRow = {
  readonly title: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly assetRefs: readonly z.output<typeof assetRef>[];
};

type DocumentRow = DocumentMetadataRow & {
  readonly scene: z.output<typeof saveInput>["scene"];
};

const metadataColumns =
  'title, revision, updated_at as "updatedAt", asset_refs as "assetRefs"';
const notFound = { status: 404, body: { code: "document-not-found" } } as const;
const methodNotAllowed = {
  status: 405,
  body: { code: "method-not-allowed" },
} as const;

export const handleDocument = async (
  request: ApiRequest,
  deps: ApiDeps,
  ownerUid: string,
): Promise<ApiResponse> => {
  if (request.path === "/documents") {
    if (request.method !== "GET") {
      return methodNotAllowed;
    }
    const { rows } = await deps.pool.query<
      DocumentMetadataRow & { readonly id: string }
    >(
      `select id, ${metadataColumns} from documents where owner_uid = $1
       order by updated_at desc, id asc`,
      [ownerUid],
    );
    return {
      status: 200,
      body: {
        documents: rows.map((row) => ({
          ...row,
          ownerUid,
          updatedAt: Number(row.updatedAt),
        })),
      },
    };
  }

  const [, rawId, rawAssetId] =
    request.path.match(/^\/documents\/([^/]+)(?:\/assets\/([^/]+))?$/) ?? [];
  const id = pathId.safeParse(rawId);
  if (!id.success) {
    return { status: 400, body: { code: "invalid-document-id" } };
  }
  const key = [id.data, ownerUid];
  const scope: Scope = ["document", ownerUid, id.data];
  if (rawAssetId !== undefined) {
    return handleAttachment(
      { pool: deps.pool, scope, rawFileId: rawAssetId },
      request,
    );
  }

  if (request.method === "GET") {
    const result = await deps.pool.query<DocumentRow>(
      `select ${metadataColumns}, scene from documents where id = $1 and owner_uid = $2`,
      key,
    );
    const row = result.rows[0];
    return row
      ? {
          status: 200,
          body: {
            id: id.data,
            ownerUid,
            ...row,
            updatedAt: Number(row.updatedAt),
          },
        }
      : notFound;
  }

  if (request.method === "DELETE") {
    return withAttachmentWrite(deps.pool, async (client) => {
      const { rowCount } = await client.query(
        "delete from documents where id = $1 and owner_uid = $2 returning id",
        key,
      );
      if (rowCount === 0) {
        return notFound;
      }
      for (const table of [
        "attachment_refs",
        "attachments",
        "scene_receipts",
        "attachment_resources",
      ] as const) {
        await client.query(`delete from ${table} where ${scopeWhere}`, [
          ...scope,
        ]);
      }
      return { status: 204, body: {} };
    });
  }

  if (request.method !== "PUT") {
    return methodNotAllowed;
  }
  const input = saveInput.safeParse(request.body);
  if (!input.success) {
    return { status: 400, body: { code: "invalid-document-payload" } };
  }
  const { baseRevision, title, scene, assetRefs } = input.data;
  if (
    assetRefs.some(
      (ref) => ref.ownerUid !== ownerUid || ref.documentId !== id.data,
    )
  ) {
    return { status: 400, body: { code: "foreign-asset-ref" } };
  }
  return saveScene({ pool: deps.pool, scope }, input.data, async (client) => {
    const current = await client.query<{ revision: number }>(
      "select revision from documents where id = $1 and owner_uid = $2 for update",
      key,
    );
    const prior = current.rows[0];
    if (!prior && baseRevision !== 0) {
      return notFound;
    }
    if (
      prior &&
      (prior.revision !== baseRevision || prior.revision === MAX_REVISION)
    ) {
      return {
        status: 409,
        body: {
          code:
            prior.revision === baseRevision
              ? "revision-exhausted"
              : "stale-revision",
          currentRevision: prior.revision,
        },
      };
    }
    const ids = [...new Set(assetRefs.map((ref) => ref.assetId))];
    if (!(await validateAttachments(client, scope, ids))) {
      return missingAttachment;
    }
    const updatedAt = Date.now();
    const revision = baseRevision + 1;
    const values = [
      ...key,
      revision,
      title,
      updatedAt,
      JSON.stringify(scene),
      JSON.stringify(assetRefs),
    ];
    if (prior) {
      await client.query(
        `update documents set revision = $3, title = $4, updated_at = $5,
           scene = $6, asset_refs = $7 where id = $1 and owner_uid = $2`,
        values,
      );
    } else {
      await client.query(
        `insert into documents (id, owner_uid, revision, title, updated_at, scene, asset_refs)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        values,
      );
    }
    await ensureScope(client, scope);
    await publishAttachments(client, scope, ids);
    return { status: prior ? 200 : 201, body: { revision, updatedAt } };
  });
};

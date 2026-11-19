import { z } from "zod";

import type { ApiDeps, ApiRequest, ApiResponse } from "./app.ts";

const pathId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const assetRef = z.strictObject({
  ownerUid: z.string(),
  documentId: pathId,
  assetId: pathId,
});
const maxRevision = 2_147_483_647;
const saveInput = z.strictObject({
  title: z
    .string()
    .max(1024)
    .refine((title) => !title.includes("\0")),
  baseRevision: z.number().int().min(0).max(maxRevision),
  scene: z
    .object({ elements: z.array(z.record(z.string(), z.json())) })
    .catchall(z.json()),
  assetRefs: z.array(assetRef),
});

type DocumentRow = {
  readonly title: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly scene: z.output<typeof saveInput>["scene"];
  readonly assetRefs: readonly z.output<typeof assetRef>[];
};

const columns =
  'title, revision, updated_at as "updatedAt", scene, asset_refs as "assetRefs"';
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
  const [, rawId, assets, rawAssetId] =
    request.path.match(/^\/documents\/([^/]+)(\/assets(?:\/([^/]+))?)?$/) ?? [];
  const id = pathId.safeParse(rawId);
  if (!id.success) {
    return { status: 400, body: { code: "invalid-document-id" } };
  }
  const scope = [id.data, ownerUid];

  if (assets) {
    if (
      rawAssetId === undefined
        ? request.method !== "POST"
        : request.method !== "GET"
    ) {
      return methodNotAllowed;
    }
    const assetId =
      rawAssetId === undefined ? undefined : pathId.safeParse(rawAssetId);
    if (assetId && !assetId.success) {
      return { status: 400, body: { code: "invalid-asset-id" } };
    }
    const owned = await deps.pool.query(
      "select 1 from documents where id = $1 and owner_uid = $2",
      scope,
    );
    if (owned.rowCount === 0) {
      return notFound;
    }
    if (!deps.documentAssets) {
      return { status: 503, body: { code: "document-assets-unavailable" } };
    }
    return deps.documentAssets({
      ownerUid,
      documentId: id.data,
      assetId: assetId?.data,
    });
  }

  if (request.method === "GET") {
    const result = await deps.pool.query<DocumentRow>(
      `select ${columns} from documents where id = $1 and owner_uid = $2`,
      scope,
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
  const updatedAt = Date.now();
  const values = [
    ...scope,
    baseRevision,
    title,
    updatedAt,
    JSON.stringify(scene),
    JSON.stringify(assetRefs),
  ];
  const saved = await deps.pool.query<{ revision: number }>(
    `update documents set title = $4, updated_at = $5, scene = $6,
       asset_refs = $7, revision = revision + 1
     where id = $1 and owner_uid = $2 and revision = $3 and revision < ${maxRevision}
     returning revision`,
    values,
  );
  if (saved.rows[0]) {
    return {
      status: 200,
      body: { revision: saved.rows[0].revision, updatedAt },
    };
  }
  if (baseRevision === 0) {
    const created = await deps.pool.query<{ revision: number }>(
      `insert into documents (id, owner_uid, revision, title, updated_at, scene, asset_refs)
       values ($1, $2, $3::integer + 1, $4, $5, $6, $7)
       on conflict (owner_uid, id) do nothing returning revision`,
      values,
    );
    if (created.rows[0]) {
      return {
        status: 201,
        body: { revision: created.rows[0].revision, updatedAt },
      };
    }
  }
  const current = await deps.pool.query<{ revision: number }>(
    "select revision from documents where id = $1 and owner_uid = $2",
    scope,
  );
  const row = current.rows[0];
  if (!row) {
    return notFound;
  }
  return {
    status: 409,
    body: {
      code:
        row.revision === maxRevision && baseRevision === maxRevision
          ? "revision-exhausted"
          : "stale-revision",
      currentRevision: row.revision,
    },
  };
};

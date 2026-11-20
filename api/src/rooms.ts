import { z } from "zod";

import {
  ensureScope,
  fileIds,
  MAX_REVISION,
  pathId,
  revisionInput,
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

const roomPayload = z.strictObject({
  baseRevision: revisionInput,
  sceneVersion: revisionInput,
  iv: z.base64().min(1),
  ciphertext: z.base64().min(1),
  fileIds: fileIds.default([]),
});
type Room = {
  readonly scene_version: number;
  readonly revision: number;
  readonly iv: Buffer;
  readonly ciphertext: Buffer;
  readonly page_setup: unknown;
  readonly file_ids: readonly string[];
};
const notFound = { status: 404, body: { code: "room-not-found" } } as const;

export const handleRoom = async (
  request: ApiRequest,
  pool: Pool,
): Promise<ApiResponse> => {
  const match = request.path.match(/^\/rooms\/([^/]+)(?:\/files\/([^/]+))?$/);
  if (!match) {
    return notFound;
  }
  const [, rawRoomId, rawFileId] = match;
  if (request.method === "GET" && rawFileId === undefined) {
    // A2 decoded IDs before looking them up; keep that read behavior for old rows.
    let roomId: string;
    try {
      roomId = decodeURIComponent(rawRoomId);
    } catch (error) {
      if (error instanceof URIError) {
        return notFound;
      }
      throw error;
    }
    if (roomId.includes("\0")) {
      return notFound;
    }
    const { rows } = await pool.query<Room>(
      "select scene_version, revision, iv, ciphertext, page_setup, file_ids from room_scenes where room_id = $1",
      [roomId],
    );
    const row = rows[0];
    if (!row) {
      return notFound;
    }
    return {
      status: 200,
      body: {
        sceneVersion: row.scene_version,
        iv: row.iv.toString("base64"),
        ciphertext: row.ciphertext.toString("base64"),
        ...(row.revision === 0
          ? { pageSetup: row.page_setup }
          : { revision: row.revision, fileIds: row.file_ids }),
      },
    };
  }
  const id = pathId.safeParse(rawRoomId);
  if (!id.success) {
    return { status: 400, body: { code: "invalid-room-id" } };
  }
  const scope: Scope = ["room", "", id.data];
  if (rawFileId !== undefined) {
    return handleAttachment({ pool, scope, rawFileId }, request);
  }
  if (request.method !== "PUT") {
    return { status: 405, body: { code: "method-not-allowed" } };
  }
  const payload = roomPayload.safeParse(request.body);
  if (!payload.success) {
    return { status: 400, body: { code: "invalid-room-payload" } };
  }
  const { baseRevision, sceneVersion, iv, ciphertext } = payload.data;
  return saveScene({ pool, scope }, payload.data, async (client) => {
    const { rows } = await client.query<{ revision: number }>(
      "select revision from room_scenes where room_id = $1 for update",
      [id.data],
    );
    const prior = rows[0];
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
            baseRevision === prior.revision
              ? "revision-exhausted"
              : "stale-revision",
          currentRevision: prior.revision,
        },
      };
    }
    const ids = [...new Set(payload.data.fileIds)];
    if (!(await validateAttachments(client, scope, ids))) {
      return missingAttachment;
    }
    const revision = baseRevision + 1;
    await client.query(
      `insert into room_scenes
         (room_id, scene_version, iv, ciphertext, updated_at, revision, file_ids)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (room_id) do update set
         scene_version = excluded.scene_version, iv = excluded.iv,
         ciphertext = excluded.ciphertext, page_setup = null,
         updated_at = excluded.updated_at, revision = excluded.revision,
         file_ids = excluded.file_ids`,
      [
        id.data,
        sceneVersion,
        Buffer.from(iv, "base64"),
        Buffer.from(ciphertext, "base64"),
        Date.now(),
        revision,
        ids,
      ],
    );
    await ensureScope(client, scope);
    await publishAttachments(client, scope, ids);
    return { status: prior ? 200 : 201, body: { revision } };
  });
};

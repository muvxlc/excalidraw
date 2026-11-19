import { handleDocument } from "./documents.ts";

import type { DocumentAssets } from "./documentAssets.ts";
import type { Pool } from "pg";

export type ApiRequest = {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly bootstrapToken?: string;
  readonly body?: unknown;
};

export type ApiResponse = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

export type ApiDeps = {
  readonly pool: Pool;
  readonly verifyToken: (idToken: string) => Promise<{ readonly uid: string }>;
  readonly bootstrapToken: string;
  readonly documentAssets?: DocumentAssets;
};

const unauthorized = (): ApiResponse => ({
  status: 401,
  body: { code: "unauthenticated" },
});

const readBearerUid = async (request: ApiRequest, deps: ApiDeps) => {
  const match = (request.authorization ?? "").match(/^Bearer (.+)$/);
  if (!match) {
    return null;
  }
  try {
    return (await deps.verifyToken(match[1])).uid;
  } catch {
    return null;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readRoomPayload = (body: unknown) => {
  if (!isRecord(body)) {
    return null;
  }
  const { sceneVersion, iv, ciphertext, pageSetup } = body;
  if (
    typeof sceneVersion !== "number" ||
    !Number.isInteger(sceneVersion) ||
    sceneVersion < 0 ||
    typeof iv !== "string" ||
    typeof ciphertext !== "string"
  ) {
    return null;
  }
  return {
    sceneVersion,
    iv: Buffer.from(iv, "base64"),
    ciphertext: Buffer.from(ciphertext, "base64"),
    pageSetup: pageSetup ?? null,
  };
};

/**
 * Rooms are path-capability storage: the room key never reaches this server,
 * so a request is authorised by knowing the room id (same accepted risk as the
 * Firebase adapter). Ciphertext is stored verbatim and never decrypted here.
 */
const handleRoom = async (
  request: ApiRequest,
  deps: ApiDeps,
  roomId: string,
): Promise<ApiResponse> => {
  if (request.method === "GET") {
    const result = await deps.pool.query<{
      scene_version: number;
      iv: Buffer;
      ciphertext: Buffer;
      page_setup: unknown;
    }>(
      `select scene_version, iv, ciphertext, page_setup
       from room_scenes where room_id = $1`,
      [roomId],
    );
    const row = result.rows[0];
    if (!row) {
      return { status: 404, body: { code: "room-not-found" } };
    }
    return {
      status: 200,
      body: {
        sceneVersion: row.scene_version,
        iv: row.iv.toString("base64"),
        ciphertext: row.ciphertext.toString("base64"),
        pageSetup: row.page_setup,
      },
    };
  }

  if (request.method === "PUT") {
    const payload = readRoomPayload(request.body);
    if (!payload) {
      return { status: 400, body: { code: "invalid-room-payload" } };
    }
    await deps.pool.query(
      `insert into room_scenes
         (room_id, scene_version, iv, ciphertext, page_setup, updated_at)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (room_id) do update set
         scene_version = excluded.scene_version,
         iv = excluded.iv,
         ciphertext = excluded.ciphertext,
         page_setup = excluded.page_setup,
         updated_at = excluded.updated_at`,
      [
        roomId,
        payload.sceneVersion,
        payload.iv,
        payload.ciphertext,
        payload.pageSetup,
        Date.now(),
      ],
    );
    return { status: 204, body: {} };
  }

  return { status: 405, body: { code: "method-not-allowed" } };
};

export const handleRequest = async (
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> => {
  if (request.method === "GET" && request.path === "/health") {
    return { status: 200, body: { ok: true } };
  }

  const roomMatch = request.path.match(/^\/rooms\/([^/]+)$/);

  const uid = await readBearerUid(request, deps);
  if (roomMatch) {
    return handleRoom(request, deps, decodeURIComponent(roomMatch[1]));
  }
  if (!uid) {
    return unauthorized();
  }

  if (request.path.startsWith("/documents/")) {
    return handleDocument(request, deps, uid);
  }

  if (request.method === "GET" && request.path === "/me") {
    const admin = await deps.pool.query("select 1 from admins where uid = $1", [
      uid,
    ]);
    return {
      status: 200,
      body: { uid, isAdmin: admin.rowCount === 1 },
    };
  }

  if (request.method === "POST" && request.path === "/admin/bootstrap") {
    if (
      !deps.bootstrapToken ||
      request.bootstrapToken !== deps.bootstrapToken
    ) {
      return { status: 403, body: { code: "bootstrap-token-required" } };
    }

    const client = await deps.pool.connect();
    try {
      await client.query("begin");
      const existing = await client.query("select uid from admins limit 1");
      if ((existing.rowCount ?? 0) > 0) {
        await client.query("rollback");
        return { status: 403, body: { code: "already-bootstrapped" } };
      }
      await client.query("insert into admins (uid) values ($1)", [uid]);
      await client.query(
        "insert into audit (actor, target, action) values ($1, $2, $3)",
        [uid, uid, "bootstrap-admin"],
      );
      await client.query("commit");
      return { status: 201, body: { uid, role: "admin" } };
    } catch {
      await client.query("rollback");
      return { status: 409, body: { code: "bootstrap-conflict" } };
    } finally {
      client.release();
    }
  }

  return { status: 404, body: { code: "not-found" } };
};

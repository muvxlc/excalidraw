import { handleDocument } from "./documents.ts";
import { handleRoom } from "./rooms.ts";
import { handleShare } from "./shares.ts";

import type { Pool } from "pg";

export type ApiRequest = {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly bootstrapToken?: string;
  readonly body?: unknown;
};

export type ApiDeps = {
  readonly pool: Pool;
  readonly verifyToken: (idToken: string) => Promise<{ readonly uid: string }>;
  readonly bootstrapToken: string;
  readonly freezeWrites?: boolean;
};

export type ApiResponse = {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown> | Buffer;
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

const isWriteMethod = (method: string) => method !== "GET" && method !== "HEAD";

const writesFrozen = (): ApiResponse => ({
  status: 503,
  headers: { "retry-after": "5" },
  body: { code: "writes-frozen" },
});

export const handleRequest = async (
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> => {
  if (request.method === "GET" && request.path === "/health") {
    return { status: 200, body: { ok: true } };
  }

  if (request.path.startsWith("/rooms/")) {
    return deps.freezeWrites && isWriteMethod(request.method)
      ? writesFrozen()
      : handleRoom(request, deps.pool);
  }
  if (request.path.startsWith("/shares/")) {
    return deps.freezeWrites && isWriteMethod(request.method)
      ? writesFrozen()
      : handleShare(request, deps.pool);
  }

  const uid = await readBearerUid(request, deps);
  if (!uid) {
    return unauthorized();
  }

  if (deps.freezeWrites && isWriteMethod(request.method)) {
    return writesFrozen();
  }

  if (request.path === "/documents" || request.path.startsWith("/documents/")) {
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

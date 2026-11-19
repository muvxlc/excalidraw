import type { Firestore } from "firebase-admin/firestore";

export type ApiRequest = {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly bootstrapToken?: string;
};

export type ApiResponse = {
  readonly status: number;
  readonly body: Record<string, unknown>;
};

export type ApiDeps = {
  readonly db: Firestore;
  readonly verifyIdToken: (
    idToken: string,
  ) => Promise<{ readonly uid: string }>;
  readonly bootstrapToken: string;
};

const readBearerUid = async (request: ApiRequest, deps: ApiDeps) => {
  const match = (request.authorization ?? "").match(/^Bearer (.+)$/);
  if (!match) {
    return null;
  }
  try {
    return (await deps.verifyIdToken(match[1])).uid;
  } catch {
    return null;
  }
};

const isAdmin = async (db: Firestore, uid: string) =>
  (await db.collection("admins").doc(uid).get()).exists;

export const handleRequest = async (
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> => {
  if (request.method === "GET" && request.path === "/health") {
    return { status: 200, body: { ok: true } };
  }

  const uid = await readBearerUid(request, deps);
  if (!uid) {
    return { status: 401, body: { code: "unauthenticated" } };
  }

  if (request.method === "GET" && request.path === "/me") {
    return {
      status: 200,
      body: { uid, isAdmin: await isAdmin(deps.db, uid) },
    };
  }

  if (request.method === "POST" && request.path === "/admin/bootstrap") {
    if (
      !deps.bootstrapToken ||
      request.bootstrapToken !== deps.bootstrapToken
    ) {
      return { status: 403, body: { code: "bootstrap-token-required" } };
    }

    const at = Date.now();
    try {
      const created = await deps.db.runTransaction(async (transaction) => {
        const admins = await transaction.get(
          deps.db.collection("admins").limit(1),
        );
        if (!admins.empty) {
          return false;
        }
        transaction.set(deps.db.collection("admins").doc(uid), {
          role: "admin",
          createdAt: at,
        });
        transaction.set(deps.db.collection("audit").doc(), {
          actor: uid,
          action: "bootstrap-admin",
          target: uid,
          at,
        });
        return true;
      });

      return created
        ? { status: 201, body: { uid, role: "admin" } }
        : { status: 403, body: { code: "already-bootstrapped" } };
    } catch {
      return { status: 409, body: { code: "bootstrap-conflict" } };
    }
  }

  return { status: 404, body: { code: "not-found" } };
};

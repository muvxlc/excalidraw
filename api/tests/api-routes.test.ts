// @vitest-environment node
import { generateKeyPairSync, sign } from "node:crypto";

import { handleRequest } from "../src/app.ts";
import {
  createAuthentikAccountStatusChecker,
  createJwksVerifier,
} from "../src/verifyToken.ts";

import { dockerAvailable, startEmptyDatabase } from "./harness.ts";

import type { Pool } from "pg";

const BOOTSTRAP_TOKEN = "test-bootstrap-token";

const deps = (pool: Pool) => ({
  pool,
  verifyToken: async (token: string) => {
    if (!token.startsWith("uid:")) {
      throw new Error("invalid token");
    }
    return { uid: token.slice(4) };
  },
  bootstrapToken: BOOTSTRAP_TOKEN,
});

const describeWithDocker = dockerAvailable ? describe : describe.skip;

describeWithDocker("trusted api", () => {
  let pool: Pool;
  let reset: () => Promise<void>;
  let stop: () => Promise<void>;

  beforeAll(async () => {
    const database = await startEmptyDatabase();
    pool = database.pool;
    reset = database.reset;
    stop = database.stop;
  }, 120_000);

  afterAll(async () => {
    await stop?.();
  }, 60_000);

  beforeEach(async () => {
    await reset();
  });

  it("serves health without credentials and rejects unauthenticated identity reads", async () => {
    const health = await handleRequest(
      { method: "GET", path: "/health" },
      deps(pool),
    );
    expect(health).toEqual({ status: 200, body: { ok: true } });

    const anonymous = await handleRequest(
      { method: "GET", path: "/me" },
      deps(pool),
    );
    expect(anonymous.status).toBe(401);

    const payload = await handleRequest(
      { method: "GET", path: "/me", authorization: "Bearer uid:userA" },
      deps(pool),
    );
    expect(payload).toEqual({
      status: 200,
      body: { uid: "userA", isAdmin: false },
    });
  });

  it("bootstraps exactly one admin with an audit record and refuses later attempts", async () => {
    const withoutToken = await handleRequest(
      {
        method: "POST",
        path: "/admin/bootstrap",
        authorization: "Bearer uid:operator",
      },
      deps(pool),
    );
    expect(withoutToken).toEqual({
      status: 403,
      body: { code: "bootstrap-token-required" },
    });

    const bootstrapped = await handleRequest(
      {
        method: "POST",
        path: "/admin/bootstrap",
        authorization: "Bearer uid:operator",
        bootstrapToken: BOOTSTRAP_TOKEN,
      },
      deps(pool),
    );
    expect(bootstrapped.status).toBe(201);

    const audit = await pool.query<{ actor: string; action: string }>(
      "select actor, action from audit",
    );
    expect(audit.rows).toEqual([
      { actor: "operator", action: "bootstrap-admin" },
    ]);

    const repeated = await handleRequest(
      {
        method: "POST",
        path: "/admin/bootstrap",
        authorization: "Bearer uid:intruder",
        bootstrapToken: BOOTSTRAP_TOKEN,
      },
      deps(pool),
    );
    expect(repeated).toEqual({
      status: 403,
      body: { code: "already-bootstrapped" },
    });

    const me = await handleRequest(
      { method: "GET", path: "/me", authorization: "Bearer uid:operator" },
      deps(pool),
    );
    expect(me.body).toEqual({ uid: "operator", isAdmin: true });
  });

  it("round-trips encrypted room payloads without authentication and without listing", async () => {
    const iv = Buffer.from([1, 2, 3, 4]).toString("base64");
    const ciphertext = Buffer.from("cipher-text-bytes").toString("base64");

    const missing = await handleRequest(
      { method: "GET", path: "/rooms/room-1" },
      deps(pool),
    );
    expect(missing.status).toBe(404);

    const put = await handleRequest(
      {
        method: "PUT",
        path: "/rooms/room-1",
        body: { baseRevision: 0, sceneVersion: 3, iv, ciphertext },
      },
      deps(pool),
    );
    expect(put).toEqual({ status: 201, body: { revision: 1 } });

    const read = await handleRequest(
      { method: "GET", path: "/rooms/room-1" },
      deps(pool),
    );
    expect(read.body).toEqual({
      sceneVersion: 3,
      iv,
      ciphertext,
      revision: 1,
      fileIds: [],
    });

    const overwrite = await handleRequest(
      {
        method: "PUT",
        path: "/rooms/room-1",
        body: { baseRevision: 1, sceneVersion: 4, iv, ciphertext },
      },
      deps(pool),
    );
    expect(overwrite).toEqual({ status: 200, body: { revision: 2 } });

    const invalid = await handleRequest(
      { method: "PUT", path: "/rooms/room-2", body: { sceneVersion: -1 } },
      deps(pool),
    );
    expect(invalid).toEqual({
      status: 400,
      body: { code: "invalid-room-payload" },
    });

    const list = await handleRequest(
      { method: "GET", path: "/rooms" },
      deps(pool),
    );
    expect(list.status).toBe(401);
  });

  it("denies disabled and unavailable-status accounts on authenticated routes while keeping anonymous rooms/shares usable", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const publicJwk = publicKey.export({ format: "jwk" }) as {
      n: string;
      e: string;
    };
    const issuer = "https://auth.example.test/application/o/excalidraw";
    const audience = "excalidraw-client";
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    let now = 1_700_000_000_000;
    const signJwt = (sub: string) => {
      const body = `${encode({ alg: "RS256", kid: "k1" })}.${encode({
        sub,
        iss: issuer,
        aud: audience,
        exp: Math.floor(now / 1000) + 3600,
        iat: Math.floor(now / 1000),
      })}`;
      return `${body}.${sign(
        "RSA-SHA256",
        Buffer.from(body),
        privateKey,
      ).toString("base64url")}`;
    };

    const userActive = new Map<string, boolean>([
      ["alice", true],
      ["bob", true],
    ]);
    let upstreamUp = true;

    const apiDeps = {
      pool,
      bootstrapToken: BOOTSTRAP_TOKEN,
      verifyToken: createJwksVerifier({
        issuer,
        audience,
        clock: () => now,
        fetchJson: async (url) =>
          url.endsWith("/jwks/")
            ? { keys: [{ ...publicJwk, kty: "RSA", kid: "k1" }] }
            : { jwks_uri: `${issuer}/jwks/` },
        checkAccountActive: createAuthentikAccountStatusChecker({
          apiBaseUrl: "https://auth.example.test",
          apiToken: "svc-secret",
          maxWindowMs: 60_000,
          cacheTtlMs: 15_000,
          timeoutMs: 5_000,
          clockAllowanceMs: 5_000,
          clock: () => now,
          fetchStatus: async (url) => {
            if (!upstreamUp) {
              throw new Error("upstream down");
            }
            const username = new URL(url).searchParams.get("username") ?? "";
            const isActive = userActive.get(username);
            return {
              ok: true,
              status: 200,
              json: async () => ({
                results:
                  isActive === undefined
                    ? []
                    : [{ username, is_active: isActive }],
              }),
            };
          },
        }),
      }),
    };

    const aliceToken = signJwt("alice");
    const bobToken = signJwt("bob");

    expect(
      await handleRequest(
        { method: "GET", path: "/me", authorization: `Bearer ${aliceToken}` },
        apiDeps,
      ),
    ).toEqual({ status: 200, body: { uid: "alice", isAdmin: false } });

    expect(
      await handleRequest(
        {
          method: "PUT",
          path: "/documents/disablement-probe",
          authorization: `Bearer ${aliceToken}`,
          body: {
            title: "Before disable",
            baseRevision: 0,
            scene: { elements: [{ id: "r1" }] },
            assetRefs: [],
          },
        },
        apiDeps,
      ),
    ).toMatchObject({ status: 201, body: { revision: 1 } });

    // Disable alice and advance past cache TTL (15s < 60s O4 deadline).
    userActive.set("alice", false);
    now += 15_000;

    expect(
      await handleRequest(
        { method: "GET", path: "/me", authorization: `Bearer ${aliceToken}` },
        apiDeps,
      ),
    ).toEqual({ status: 401, body: { code: "unauthenticated" } });

    expect(
      await handleRequest(
        {
          method: "PUT",
          path: "/documents/disablement-probe",
          authorization: `Bearer ${aliceToken}`,
          body: {
            title: "Should fail",
            baseRevision: 1,
            scene: { elements: [{ id: "r2" }] },
            assetRefs: [],
          },
        },
        apiDeps,
      ),
    ).toEqual({ status: 401, body: { code: "unauthenticated" } });

    // Verify revision stayed at 1 in PostgreSQL and bob remains active.
    const dbRow = await pool.query<{ revision: number; title: string }>(
      "select revision, title from documents where owner_uid = 'alice' and id = 'disablement-probe'",
    );
    expect(dbRow.rows).toEqual([{ revision: 1, title: "Before disable" }]);

    expect(
      await handleRequest(
        { method: "GET", path: "/me", authorization: `Bearer ${bobToken}` },
        apiDeps,
      ),
    ).toEqual({ status: 200, body: { uid: "bob", isAdmin: false } });

    // Status outage fails closed after cache expiry while anonymous rooms/shares stay usable.
    upstreamUp = false;
    now += 15_000;
    expect(
      await handleRequest(
        { method: "GET", path: "/me", authorization: `Bearer ${bobToken}` },
        apiDeps,
      ),
    ).toEqual({ status: 401, body: { code: "unauthenticated" } });

    const iv = Buffer.from([1, 2, 3, 4]).toString("base64");
    const ciphertext = Buffer.from("anon-cipher").toString("base64");
    expect(
      await handleRequest({ method: "GET", path: "/health" }, apiDeps),
    ).toEqual({ status: 200, body: { ok: true } });
    expect(
      await handleRequest(
        {
          method: "PUT",
          path: "/rooms/anon-c1a-room",
          body: { baseRevision: 0, sceneVersion: 1, iv, ciphertext },
        },
        apiDeps,
      ),
    ).toEqual({ status: 201, body: { revision: 1 } });
    expect(
      await handleRequest(
        { method: "POST", path: "/shares/anon-c1a-share" },
        apiDeps,
      ),
    ).toEqual({ status: 204, body: {} });
  });

  it("blocks mutation routes with retryable 503 when freezeWrites is enabled while preserving reads", async () => {
    const frozenDeps = { ...deps(pool), freezeWrites: true };

    expect(
      await handleRequest({ method: "GET", path: "/health" }, frozenDeps),
    ).toEqual({ status: 200, body: { ok: true } });

    expect(
      await handleRequest(
        { method: "GET", path: "/me", authorization: "Bearer uid:alice" },
        frozenDeps,
      ),
    ).toEqual({ status: 200, body: { uid: "alice", isAdmin: false } });

    expect(
      await handleRequest(
        {
          method: "GET",
          path: "/documents",
          authorization: "Bearer uid:alice",
        },
        frozenDeps,
      ),
    ).toEqual({ status: 200, body: { documents: [] } });

    expect(
      await handleRequest(
        { method: "PUT", path: "/documents/unauth-freeze" },
        frozenDeps,
      ),
    ).toEqual({ status: 401, body: { code: "unauthenticated" } });

    for (const req of [
      {
        method: "PUT",
        path: "/documents/frozen-doc",
        authorization: "Bearer uid:alice",
        body: {
          title: "Frozen",
          baseRevision: 0,
          scene: { elements: [] },
          assetRefs: [],
        },
      },
      {
        method: "DELETE",
        path: "/documents/frozen-doc",
        authorization: "Bearer uid:alice",
      },
      {
        method: "PUT",
        path: "/rooms/frozen-room",
        body: {
          baseRevision: 0,
          sceneVersion: 1,
          iv: "AQIDBA==",
          ciphertext: "Y2lwaGVy",
        },
      },
      {
        method: "POST",
        path: "/shares/frozen-share",
      },
      {
        method: "POST",
        path: "/admin/bootstrap",
        authorization: "Bearer uid:alice",
        bootstrapToken: BOOTSTRAP_TOKEN,
      },
    ]) {
      expect(await handleRequest(req, frozenDeps)).toEqual({
        status: 503,
        headers: { "retry-after": "5" },
        body: { code: "writes-frozen" },
      });
    }
  });
});

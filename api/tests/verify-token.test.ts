// @vitest-environment node
import { generateKeyPairSync, sign } from "node:crypto";

import {
  createAuthentikAccountStatusChecker,
  createJwksVerifier,
} from "../src/verifyToken.ts";

const ISSUER = "https://auth.example.test/application/o/excalidraw";
const AUDIENCE = "excalidraw-client";
const KID = "kid-1";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicJwk = publicKey.export({ format: "jwk" }) as {
  n: string;
  e: string;
};

const fetchJson = async (url: string) => {
  if (url.endsWith("/.well-known/openid-configuration")) {
    return { jwks_uri: `${ISSUER}/jwks/` };
  }
  if (url.endsWith("/jwks/")) {
    return { keys: [{ ...publicJwk, kty: "RSA", kid: KID }] };
  }
  throw new Error(`unexpected fetch ${url}`);
};

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const signToken = (
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", kid: KID },
) => {
  const body = `${encode(header)}.${encode(claims)}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), privateKey).toString(
    "base64url",
  )}`;
};

const claims = (overrides: Record<string, unknown> = {}) => ({
  sub: "uid-1",
  iss: ISSUER,
  aud: AUDIENCE,
  exp: 2_000_000_000,
  iat: 1_700_000_000,
  ...overrides,
});

const verifier = createJwksVerifier({
  issuer: `${ISSUER}/`,
  audience: AUDIENCE,
  fetchJson,
  checkAccountActive: async () => true,
});

describe("authentik jwks verification", () => {
  it("accepts a token signed by the published key and returns the subject", async () => {
    await expect(verifier(signToken(claims()))).resolves.toEqual({
      uid: "uid-1",
    });
  });

  it("accepts an audience given as a list", async () => {
    await expect(
      verifier(signToken(claims({ aud: ["other", AUDIENCE] }))),
    ).resolves.toEqual({ uid: "uid-1" });
  });

  it("rejects an expired token, non-finite exp, or empty subject", async () => {
    await expect(
      verifier(signToken(claims({ exp: 1_700_000_001 }))),
    ).rejects.toThrow("invalid claims");
    await expect(verifier(signToken(claims({ exp: "never" })))).rejects.toThrow(
      "invalid claims",
    );
    await expect(verifier(signToken(claims({ sub: "" })))).rejects.toThrow(
      "invalid claims",
    );
  });

  it("rejects a foreign issuer or audience", async () => {
    await expect(
      verifier(signToken(claims({ iss: "https://evil.test" }))),
    ).rejects.toThrow("invalid claims");
    await expect(
      verifier(signToken(claims({ aud: "someone-else" }))),
    ).rejects.toThrow("invalid claims");
  });

  it("rejects a tampered payload and a non-RS256 header", async () => {
    const valid = signToken(claims());
    const [header, , signature] = valid.split(".");
    const tampered = `${header}.${encode(
      claims({ sub: "uid-2" }),
    )}.${signature}`;
    await expect(verifier(tampered)).rejects.toThrow("invalid signature");

    await expect(
      verifier(signToken(claims(), { alg: "HS256", kid: KID })),
    ).rejects.toThrow("unsupported token header");
  });
});

describe("account-disable enforcement and fail-closed status checks", () => {
  it("enforces disabled status within the 60s O4 deadline even for unexpired tokens", async () => {
    let now = 1_700_000_000_000;
    let active = true;
    const seenRequests: Array<{ url: string; auth: string | undefined }> = [];

    const checkAccountActive = createAuthentikAccountStatusChecker({
      apiBaseUrl: "https://auth.example.test/",
      apiToken: "service-token",
      maxWindowMs: 60_000,
      cacheTtlMs: 15_000,
      timeoutMs: 5_000,
      clockAllowanceMs: 5_000,
      clock: () => now,
      fetchStatus: async (url, init) => {
        seenRequests.push({ url, auth: init.headers.authorization });
        expect(init.redirect).toBe("error");
        expect(init.signal).toBeInstanceOf(AbortSignal);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [{ username: "alice", is_active: active }],
          }),
        };
      },
    });

    const guardedVerifier = createJwksVerifier({
      issuer: `${ISSUER}/`,
      audience: AUDIENCE,
      fetchJson,
      checkAccountActive,
      clock: () => now,
    });

    const token = signToken(
      claims({ sub: "alice", exp: Math.floor(now / 1000) + 3600 }),
    );
    await expect(guardedVerifier(token)).resolves.toEqual({ uid: "alice" });
    expect(seenRequests).toEqual([
      {
        url: "https://auth.example.test/api/v3/core/users/?username=alice",
        auth: "Bearer service-token",
      },
    ]);

    // Account disabled while token still has ~1h before exp; cached within 15s TTL.
    active = false;
    now += 10_000;
    await expect(guardedVerifier(token)).resolves.toEqual({ uid: "alice" });
    expect(seenRequests).toHaveLength(1);

    // At 15s (<= 60s O4 window), cache expires and token is denied.
    now += 5_000;
    await expect(guardedVerifier(token)).rejects.toThrow("account disabled");
    expect(seenRequests).toHaveLength(2);
  });

  it("fails closed on unconfigured, unreachable, HTTP error, malformed, or ambiguous status responses", async () => {
    const unconfigured = createAuthentikAccountStatusChecker({
      apiBaseUrl: "",
      apiToken: "",
    });
    await expect(unconfigured("alice")).rejects.toThrow(
      "account status source unconfigured",
    );

    let now = 1_700_000_000_000;
    let nextResult:
      | { kind: "ok"; body: unknown }
      | { kind: "http"; status: number }
      | { kind: "throw" }
      | { kind: "bad-json" } = {
      kind: "ok",
      body: { results: [{ username: "alice", is_active: true }] },
    };

    const checker = createAuthentikAccountStatusChecker({
      apiBaseUrl: "https://auth.example.test",
      apiToken: "service-token",
      cacheTtlMs: 10_000,
      timeoutMs: 5_000,
      clockAllowanceMs: 5_000,
      maxWindowMs: 60_000,
      clock: () => now,
      fetchStatus: async () => {
        if (nextResult.kind === "throw") {
          throw new Error("ECONNREFUSED");
        }
        if (nextResult.kind === "http") {
          return {
            ok: false,
            status: nextResult.status,
            json: async () => ({}),
          };
        }
        if (nextResult.kind === "bad-json") {
          return {
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError("Unexpected token");
            },
          };
        }
        const { body } = nextResult;
        return { ok: true, status: 200, json: async () => body };
      },
    });

    await expect(checker("alice")).resolves.toBe(true);

    // Expire cache and simulate outage: must NOT serve stale active=true.
    for (const failure of [
      { kind: "throw" },
      { kind: "http", status: 503 },
      { kind: "bad-json" },
      { kind: "ok", body: {} },
      { kind: "ok", body: { results: [] } },
      {
        kind: "ok",
        body: {
          results: [
            { username: "alice", is_active: true },
            { username: "alice", is_active: true },
          ],
        },
      },
      {
        kind: "ok",
        body: { results: [{ username: "alice", is_active: "yes" }] },
      },
    ] as const) {
      now += 10_001;
      nextResult = failure;
      await expect(checker("alice")).rejects.toThrow(
        "account status unavailable",
      );
    }

    // Recovers only once upstream reports active=true again.
    now += 10_001;
    nextResult = {
      kind: "ok",
      body: { results: [{ username: "alice", is_active: true }] },
    };
    await expect(checker("alice")).resolves.toBe(true);

    // Backward clock jump purges cache and forces live lookup.
    now -= 1;
    nextResult = { kind: "throw" };
    await expect(checker("alice")).rejects.toThrow(
      "account status unavailable",
    );
  });

  it("deduplicates concurrent lookups per subject and rejects over-budget O4 timing", async () => {
    expect(() =>
      createAuthentikAccountStatusChecker({
        apiBaseUrl: "https://auth.example.test",
        apiToken: "service-token",
        maxWindowMs: 60_000,
        cacheTtlMs: 55_000,
        timeoutMs: 5_000,
        clockAllowanceMs: 5_000,
      }),
    ).toThrow("account status timing exceeds max access window");

    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const checker = createAuthentikAccountStatusChecker({
      apiBaseUrl: "https://auth.example.test",
      apiToken: "service-token",
      fetchStatus: async () => {
        calls++;
        await gate;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            results: [{ username: "alice", is_active: true }],
          }),
        };
      },
    });

    const p1 = checker("alice");
    const p2 = checker("alice");
    release();
    await expect(Promise.all([p1, p2])).resolves.toEqual([true, true]);
    expect(calls).toBe(1);
  });
});

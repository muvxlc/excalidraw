// @vitest-environment node
import { generateKeyPairSync, sign } from "node:crypto";

import { createJwksVerifier } from "../src/verifyToken.ts";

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

  it("rejects an expired token", async () => {
    await expect(
      verifier(signToken(claims({ exp: 1_700_000_001 }))),
    ).rejects.toThrow("invalid claims");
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

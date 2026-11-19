import { createPublicKey, verify as verifySignature } from "node:crypto";

import type { KeyObject } from "node:crypto";

export type VerifiedToken = { readonly uid: string };
export type TokenVerifier = (token: string) => Promise<VerifiedToken>;

type Jwk = {
  readonly kid: string;
  readonly kty: string;
  readonly n: string;
  readonly e: string;
};

const normalizeIssuer = (issuer: string) => issuer.replace(/\/$/, "");

const decodeSegment = (segment: string) =>
  JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;

export const createJwksVerifier = (options: {
  readonly issuer: string;
  readonly audience: string;
  readonly fetchJson: (url: string) => Promise<unknown>;
  readonly clock?: () => number;
}): TokenVerifier => {
  const expectedIssuer = normalizeIssuer(options.issuer);
  let keys = new Map<string, KeyObject>();

  const loadKeys = async () => {
    const discovery = (await options.fetchJson(
      `${expectedIssuer}/.well-known/openid-configuration`,
    )) as { jwks_uri?: string };
    if (!discovery.jwks_uri) {
      throw new Error("issuer has no jwks_uri");
    }
    const jwks = (await options.fetchJson(discovery.jwks_uri)) as {
      keys?: readonly Jwk[];
    };
    keys = new Map(
      (jwks.keys ?? [])
        .filter((key) => key.kty === "RSA")
        .map((key) => [
          key.kid,
          createPublicKey({
            key: { kty: "RSA", n: key.n, e: key.e },
            format: "jwk",
          }),
        ]),
    );
  };

  return async (token) => {
    const [rawHeader, rawPayload, rawSignature] = token.split(".");
    if (!rawHeader || !rawPayload || !rawSignature) {
      throw new Error("malformed token");
    }
    const header = decodeSegment(rawHeader);
    if (header.alg !== "RS256" || typeof header.kid !== "string") {
      throw new Error("unsupported token header");
    }

    if (!keys.has(header.kid)) {
      await loadKeys();
    }
    const publicKey = keys.get(header.kid);
    if (!publicKey) {
      throw new Error("signing key not found");
    }

    const signatureValid = verifySignature(
      "RSA-SHA256",
      Buffer.from(`${rawHeader}.${rawPayload}`),
      publicKey,
      Buffer.from(rawSignature, "base64url"),
    );
    if (!signatureValid) {
      throw new Error("invalid signature");
    }

    const claims = decodeSegment(rawPayload);
    const nowSeconds = Math.floor((options.clock?.() ?? Date.now()) / 1000);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];

    if (
      typeof claims.iss !== "string" ||
      normalizeIssuer(claims.iss) !== expectedIssuer ||
      !audience.includes(options.audience) ||
      typeof claims.sub !== "string" ||
      typeof claims.exp !== "number" ||
      nowSeconds >= claims.exp ||
      (typeof claims.nbf === "number" && nowSeconds < claims.nbf)
    ) {
      throw new Error("invalid claims");
    }

    return { uid: claims.sub };
  };
};

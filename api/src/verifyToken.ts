import { createPublicKey, verify as verifySignature } from "node:crypto";

import type { KeyObject } from "node:crypto";

export type VerifiedToken = { readonly uid: string };
export type TokenVerifier = (token: string) => Promise<VerifiedToken>;
export type AccountStatusChecker = (uid: string) => Promise<boolean>;

export const DEFAULT_ACCOUNT_DISABLE_MAX_WINDOW_MS = 60_000;
export const DEFAULT_ACCOUNT_STATUS_CACHE_TTL_MS = 15_000;
export const DEFAULT_ACCOUNT_STATUS_TIMEOUT_MS = 5_000;
export const DEFAULT_ACCOUNT_STATUS_CLOCK_ALLOWANCE_MS = 5_000;
const MAX_STATUS_CACHE_ENTRIES = 10_000;

export type AuthentikAccountStatusOptions = {
  readonly apiBaseUrl: string;
  readonly apiToken: string;
  readonly maxWindowMs?: number;
  readonly cacheTtlMs?: number;
  readonly timeoutMs?: number;
  readonly clockAllowanceMs?: number;
  readonly clock?: () => number;
  readonly fetchStatus?: (
    url: string,
    init: {
      readonly headers: Readonly<Record<string, string>>;
      readonly signal: AbortSignal;
      readonly redirect: "error";
    },
  ) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly json: () => Promise<unknown>;
  }>;
  readonly onError?: (code: string) => void;
};

type CachedAccountStatus = {
  readonly active: boolean;
  readonly checkedAt: number;
};

export const createAuthentikAccountStatusChecker = (
  options: AuthentikAccountStatusOptions,
): AccountStatusChecker => {
  const maxWindowMs =
    options.maxWindowMs ?? DEFAULT_ACCOUNT_DISABLE_MAX_WINDOW_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_ACCOUNT_STATUS_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ACCOUNT_STATUS_TIMEOUT_MS;
  const clockAllowanceMs =
    options.clockAllowanceMs ?? DEFAULT_ACCOUNT_STATUS_CLOCK_ALLOWANCE_MS;

  if (
    !Number.isFinite(maxWindowMs) ||
    !Number.isFinite(cacheTtlMs) ||
    !Number.isFinite(timeoutMs) ||
    !Number.isFinite(clockAllowanceMs) ||
    maxWindowMs <= 0 ||
    cacheTtlMs < 0 ||
    timeoutMs <= 0 ||
    clockAllowanceMs < 0 ||
    cacheTtlMs + timeoutMs + clockAllowanceMs > maxWindowMs
  ) {
    throw new Error("account status timing exceeds max access window");
  }

  const normalizedBase = options.apiBaseUrl.trim().replace(/\/+$/, "");
  const apiToken = options.apiToken.trim();
  if (!normalizedBase || !apiToken) {
    return async () => {
      options.onError?.("account-status-unconfigured");
      throw new Error("account status source unconfigured");
    };
  }

  const clock = options.clock ?? Date.now;
  const fetchStatus =
    options.fetchStatus ??
    ((url, init) =>
      fetch(url, {
        method: "GET",
        headers: init.headers,
        signal: init.signal,
        redirect: init.redirect,
      }));
  // ponytail: single-process LRU map; swap for shared store if multi-replica API shares negative cache.
  const cache = new Map<string, CachedAccountStatus>();
  const inFlight = new Map<string, Promise<boolean>>();

  const remember = (uid: string, entry: CachedAccountStatus) => {
    if (cacheTtlMs <= 0) {
      return;
    }
    cache.delete(uid);
    if (cache.size >= MAX_STATUS_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    cache.set(uid, entry);
  };

  return async (uid) => {
    if (!uid) {
      throw new Error("invalid subject");
    }
    const now = clock();
    const cached = cache.get(uid);
    if (cached !== undefined) {
      if (now >= cached.checkedAt && now - cached.checkedAt < cacheTtlMs) {
        return cached.active;
      }
      cache.delete(uid);
    }

    const activeProbe = inFlight.get(uid);
    if (activeProbe) {
      return activeProbe;
    }

    const probe = (async () => {
      const startedAt = clock();
      const url = `${normalizedBase}/api/v3/core/users/?username=${encodeURIComponent(
        uid,
      )}`;
      let response: Awaited<ReturnType<typeof fetchStatus>>;
      try {
        response = await fetchStatus(url, {
          headers: {
            authorization: `Bearer ${apiToken}`,
            accept: "application/json",
          },
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        });
      } catch {
        options.onError?.("account-status-unreachable");
        throw new Error("account status unavailable");
      }

      if (!response.ok) {
        options.onError?.("account-status-http-error");
        throw new Error("account status unavailable");
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        options.onError?.("account-status-invalid-json");
        throw new Error("account status unavailable");
      }

      const results =
        typeof payload === "object" &&
        payload !== null &&
        Array.isArray((payload as { results?: unknown }).results)
          ? (payload as { results: unknown[] }).results
          : null;
      if (!results) {
        options.onError?.("account-status-malformed");
        throw new Error("account status unavailable");
      }

      const matches = results.filter(
        (
          entry,
        ): entry is {
          readonly username: string;
          readonly is_active: boolean;
        } =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as { username?: unknown }).username === uid &&
          typeof (entry as { is_active?: unknown }).is_active === "boolean",
      );
      if (matches.length !== 1) {
        options.onError?.("account-status-ambiguous");
        throw new Error("account status unavailable");
      }

      const active = matches[0].is_active;
      remember(uid, { active, checkedAt: startedAt });
      return active;
    })().finally(() => {
      inFlight.delete(uid);
    });

    inFlight.set(uid, probe);
    return probe;
  };
};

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
  readonly checkAccountActive: AccountStatusChecker;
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
      claims.sub.length === 0 ||
      typeof claims.exp !== "number" ||
      !Number.isFinite(claims.exp) ||
      nowSeconds >= claims.exp ||
      (typeof claims.nbf === "number" &&
        (!Number.isFinite(claims.nbf) || nowSeconds < claims.nbf))
    ) {
      throw new Error("invalid claims");
    }

    if (!(await options.checkAccountActive(claims.sub))) {
      throw new Error("account disabled");
    }

    return { uid: claims.sub };
  };
};

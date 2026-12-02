import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { handleRequest } from "./app.ts";
import { pruneExpired, withAttachmentWrite } from "./attachmentStorage.ts";
import { applyMigrations, createPool } from "./db.ts";
import { BodyTooLarge, readRequestBody } from "./requestBody.ts";
import {
  createAuthentikAccountStatusChecker,
  createJwksVerifier,
  DEFAULT_ACCOUNT_DISABLE_MAX_WINDOW_MS,
  DEFAULT_ACCOUNT_STATUS_CACHE_TTL_MS,
  DEFAULT_ACCOUNT_STATUS_CLOCK_ALLOWANCE_MS,
  DEFAULT_ACCOUNT_STATUS_TIMEOUT_MS,
} from "./verifyToken.ts";

import type { ApiResponse } from "./app.ts";

const parseIntEnv = (name: string, fallback: number) => {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new Error(`${name} must be an integer`);
  }
  return value;
};

const deriveAuthentikApiBaseUrl = (
  explicitUrl: string | undefined,
  issuer: string | undefined,
) => {
  const trimmedExplicit = explicitUrl?.trim() ?? "";
  const raw = trimmedExplicit || issuer?.trim() || "";
  if (!raw) {
    return "";
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }
    return trimmedExplicit
      ? `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "")
      : parsed.origin;
  } catch {
    return "";
  }
};

const isTrueEnv = (value: string | undefined) => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
};

const port = Number(process.env.PORT ?? 3083);
const issuer = process.env.AUTHENTIK_ISSUER ?? "";
const apiBaseUrl = deriveAuthentikApiBaseUrl(
  process.env.AUTHENTIK_API_URL,
  issuer,
);
const apiToken = process.env.AUTHENTIK_API_TOKEN ?? "";
const maxWindowMs = parseIntEnv(
  "ACCOUNT_DISABLE_MAX_WINDOW_MS",
  DEFAULT_ACCOUNT_DISABLE_MAX_WINDOW_MS,
);
const cacheTtlMs = parseIntEnv(
  "ACCOUNT_STATUS_CACHE_TTL_MS",
  DEFAULT_ACCOUNT_STATUS_CACHE_TTL_MS,
);
const statusTimeoutMs = parseIntEnv(
  "ACCOUNT_STATUS_TIMEOUT_MS",
  DEFAULT_ACCOUNT_STATUS_TIMEOUT_MS,
);
const clockAllowanceMs = parseIntEnv(
  "ACCOUNT_STATUS_CLOCK_ALLOWANCE_MS",
  DEFAULT_ACCOUNT_STATUS_CLOCK_ALLOWANCE_MS,
);

if (!apiBaseUrl || !apiToken.trim()) {
  process.stderr.write("excalidraw-api auth-status-unconfigured fail-closed\n");
}

const checkAccountActive = createAuthentikAccountStatusChecker({
  apiBaseUrl,
  apiToken,
  maxWindowMs,
  cacheTtlMs,
  timeoutMs: statusTimeoutMs,
  clockAllowanceMs,
  onError: (code) => {
    process.stderr.write(`excalidraw-api auth-status-failed code=${code}\n`);
  },
});

const pool = createPool();
const deps = {
  pool,
  verifyToken: createJwksVerifier({
    issuer,
    audience: process.env.AUTHENTIK_CLIENT_ID ?? "",
    fetchJson: async (url: string) => {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(statusTimeoutMs),
      });
      if (!response.ok) {
        throw new Error(`oidc metadata request failed: ${response.status}`);
      }
      return response.json() as Promise<unknown>;
    },
    checkAccountActive,
  }),
  bootstrapToken: process.env.EXCALIDRAW_BOOTSTRAP_TOKEN ?? "",
  freezeWrites: isTrueEnv(process.env.EXCALIDRAW_FREEZE_WRITES),
};

await applyMigrations(pool);
await withAttachmentWrite(pool, pruneExpired);

// Request/response paths never log URLs or request payloads.
const expiryTimer = setInterval(() => {
  void withAttachmentWrite(pool, pruneExpired).catch(() => {
    process.stderr.write("excalidraw-api attachment-expiry-failed\n");
  });
}, 15 * 60 * 1000).unref();

const server = createServer(async (request, response) => {
  const requestId = randomUUID();
  const reply = ({ status, headers, body }: ApiResponse) => {
    if (response.destroyed) {
      return;
    }
    const binary = Buffer.isBuffer(body);
    response.writeHead(status, {
      ...headers,
      "content-type": binary ? "application/octet-stream" : "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-request-id": requestId,
      ...(binary ? { "content-length": body.length } : {}),
    });
    response.end(
      status === 204 ? undefined : binary ? body : JSON.stringify(body),
    );
  };

  try {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const body = await readRequestBody(request, path);
    const result = await handleRequest(
      {
        method: request.method ?? "GET",
        path,
        authorization: request.headers.authorization,
        bootstrapToken:
          typeof request.headers["x-bootstrap-token"] === "string"
            ? request.headers["x-bootstrap-token"]
            : undefined,
        body,
      },
      deps,
    );
    reply(result);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      response.setHeader("connection", "close");
      reply({
        status: 413,
        body: {
          code: error.binary ? "attachment-too-large" : "json-too-large",
        },
      });
    } else if (error instanceof SyntaxError) {
      reply({ status: 400, body: { code: "invalid-json" } });
    } else if (!response.destroyed) {
      process.stderr.write(
        `excalidraw-api request-failed request_id=${requestId}\n`,
      );
      reply({ status: 500, body: { code: "internal-error" } });
    }
  }
}).listen(port, process.env.HOST ?? "0.0.0.0", () => {
  const address = server.address();
  if (address && typeof address !== "string") {
    process.stdout.write(`excalidraw-api listening on ${address.port}\n`);
  }
});
server.on("close", () => clearInterval(expiryTimer));

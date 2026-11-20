import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { handleRequest } from "./app.ts";
import { pruneExpired, withAttachmentWrite } from "./attachmentStorage.ts";
import { applyMigrations, createPool } from "./db.ts";
import { BodyTooLarge, readRequestBody } from "./requestBody.ts";
import { createJwksVerifier } from "./verifyToken.ts";

import type { ApiResponse } from "./app.ts";

const port = Number(process.env.PORT ?? 3083);
const pool = createPool();
const deps = {
  pool,
  verifyToken: createJwksVerifier({
    issuer: process.env.AUTHENTIK_ISSUER ?? "",
    audience: process.env.AUTHENTIK_CLIENT_ID ?? "",
    fetchJson: async (url: string) =>
      (await fetch(url)).json() as Promise<unknown>,
  }),
  bootstrapToken: process.env.EXCALIDRAW_BOOTSTRAP_TOKEN ?? "",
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
  const reply = ({ status, body }: ApiResponse) => {
    if (response.destroyed) {
      return;
    }
    const binary = Buffer.isBuffer(body);
    response.writeHead(status, {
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

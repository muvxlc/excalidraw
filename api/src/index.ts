import { createServer } from "node:http";

import { handleRequest } from "./app.ts";
import { applyMigrations, createPool } from "./db.ts";
import { createDocumentAssets } from "./documentAssets.ts";
import { createJwksVerifier } from "./verifyToken.ts";

import type { IncomingMessage } from "node:http";

const port = Number(process.env.PORT ?? 3083);
const invalidJson = Symbol("invalid JSON");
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
  documentAssets: createDocumentAssets(),
};

const readJsonBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    }
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const body: unknown = raw ? JSON.parse(raw) : undefined;
  return body;
};

await applyMigrations(pool);

const server = createServer(async (request, response) => {
  const reply = (status: number, body: Record<string, unknown>) => {
    response.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(JSON.stringify(body));
  };

  try {
    const body = await readJsonBody(request).catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        return invalidJson;
      }
      throw error;
    });
    if (body === invalidJson) {
      reply(400, { code: "invalid-json" });
      return;
    }
    const result = await handleRequest(
      {
        method: request.method ?? "GET",
        path: new URL(request.url ?? "/", "http://localhost").pathname,
        authorization: request.headers.authorization,
        bootstrapToken:
          typeof request.headers["x-bootstrap-token"] === "string"
            ? request.headers["x-bootstrap-token"]
            : undefined,
        body,
      },
      deps,
    );
    reply(result.status, result.body);
  } catch {
    // no-excuse-ok: catch (HTTP boundary; do not expose service details)
    reply(500, { code: "internal-error" });
  }
}).listen(port, process.env.HOST ?? "0.0.0.0", () => {
  const address = server.address();
  if (address && typeof address !== "string") {
    process.stdout.write(`excalidraw-api listening on ${address.port}\n`);
  }
});

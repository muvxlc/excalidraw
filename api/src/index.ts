import { createServer } from "node:http";

import { handleRequest } from "./app.ts";
import { applyMigrations, createPool } from "./db.ts";
import { createJwksVerifier } from "./verifyToken.ts";

import type { IncomingMessage } from "node:http";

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

const readJsonBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as unknown) : undefined;
};

await applyMigrations(pool);

createServer(async (request, response) => {
  const reply = (status: number, body: Record<string, unknown>) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };

  try {
    const result = await handleRequest(
      {
        method: request.method ?? "GET",
        path: new URL(request.url ?? "/", "http://localhost").pathname,
        authorization: request.headers.authorization,
        bootstrapToken:
          typeof request.headers["x-bootstrap-token"] === "string"
            ? request.headers["x-bootstrap-token"]
            : undefined,
        body: await readJsonBody(request),
      },
      deps,
    );
    reply(result.status, result.body);
  } catch (error) {
    reply(500, {
      code: "internal-error",
      message: error instanceof Error ? error.message : "unknown",
    });
  }
}).listen(port, () => {
  process.stdout.write(`excalidraw-api listening on ${port}\n`);
});

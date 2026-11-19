import { createServer } from "node:http";

import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

import { handleRequest } from "./app.ts";

const port = Number(process.env.PORT ?? 3083);
const firebaseApp = initializeApp();
const deps = {
  db: getFirestore(firebaseApp),
  verifyIdToken: (idToken: string) =>
    getAuth(firebaseApp).verifyIdToken(idToken),
  bootstrapToken: process.env.EXCALIDRAW_BOOTSTRAP_TOKEN ?? "",
};

createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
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
    },
    deps,
  );
  response.writeHead(result.status, { "content-type": "application/json" });
  response.end(JSON.stringify(result.body));
}).listen(port, () => {
  process.stdout.write(`excalidraw-api listening on ${port}\n`);
});

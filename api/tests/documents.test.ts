// @vitest-environment node
import { handleRequest } from "../src/app.ts";

import { dockerAvailable, startEmptyDatabase } from "./harness.ts";

let database: Awaited<ReturnType<typeof startEmptyDatabase>>;

beforeAll(async () => {
  database = await startEmptyDatabase();
}, 120_000);

afterAll(async () => {
  await database?.stop();
}, 60_000);

const request = (method: string, uid: string, body?: unknown) =>
  handleRequest(
    { method, path: "/documents/qa-doc", authorization: `Bearer ${uid}`, body },
    {
      pool: database.pool,
      verifyToken: async (token) => ({ uid: token }),
      bootstrapToken: "",
    },
  );

const itWithDocker = dockerAvailable ? it : it.skip;

itWithDocker("commits exactly one owner save at a given revision", async () => {
  const scene = { elements: [] };
  const payload = { title: "QA", baseRevision: 0, scene, assetRefs: [] };
  expect(await request("PUT", "alice", payload)).toMatchObject({
    status: 201,
    body: { revision: 1 },
  });

  const titles = ["First edit", "Second edit"];
  const results = await Promise.all(
    titles.map((title) =>
      request("PUT", "alice", { ...payload, title, baseRevision: 1 }),
    ),
  );

  expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(results.find(({ status }) => status === 409)?.body).toEqual({
    code: "stale-revision",
    currentRevision: 2,
  });
  expect(await request("GET", "alice")).toMatchObject({
    status: 200,
    body: {
      revision: 2,
      title: titles[results.findIndex(({ status }) => status === 200)],
      scene,
    },
  });
});

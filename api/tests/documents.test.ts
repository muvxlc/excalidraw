// @vitest-environment node
import { handleRequest } from "../src/app.ts";

import { dockerAvailable, startEmptyDatabase } from "./harness.ts";

let database: Awaited<ReturnType<typeof startEmptyDatabase>>;

const request = (
  method: string,
  uid: string,
  {
    path = "/documents/qa-doc",
    body,
  }: {
    readonly path?: string;
    readonly body?: unknown;
  } = {},
) =>
  handleRequest(
    { method, path, authorization: `Bearer ${uid}`, body },
    {
      pool: database.pool,
      verifyToken: async (token) => ({ uid: token }),
      bootstrapToken: "",
    },
  );

const describeWithDocker = dockerAvailable ? describe : describe.skip;

describeWithDocker("owner documents", () => {
  beforeAll(async () => {
    database = await startEmptyDatabase();
  }, 120_000);

  afterAll(async () => {
    await database?.stop();
  }, 60_000);

  it("publishes only durable attachments and replays a committed save receipt", async () => {
    const path = "/documents/with-files";
    const assetPath = `${path}/assets/image`;
    const payload = {
      title: "With image",
      baseRevision: 0,
      scene: { elements: [{ id: "image" }] },
      assetRefs: [
        { ownerUid: "alice", documentId: "with-files", assetId: "image" },
      ],
    };
    expect(await request("PUT", "alice", { path, body: payload })).toEqual({
      status: 400,
      body: { code: "missing-attachment" },
    });
    expect(await request("GET", "alice", { path })).toMatchObject({
      status: 404,
    });
    expect(
      await request("PUT", "alice", {
        path: assetPath,
        body: Buffer.from([0, 255, 1]),
      }),
    ).toMatchObject({ status: 204 });
    const receipt = await request("PUT", "alice", { path, body: payload });
    expect(receipt).toMatchObject({ status: 201, body: { revision: 1 } });
    expect(
      await request("PUT", "alice", {
        path,
        body: { ...payload, title: "Updated", baseRevision: 1 },
      }),
    ).toMatchObject({ status: 200, body: { revision: 2 } });
    expect(await request("PUT", "alice", { path, body: payload })).toEqual(
      receipt,
    );
    expect(await request("GET", "alice", { path })).toMatchObject({
      status: 200,
      body: { title: "Updated", revision: 2, assetRefs: payload.assetRefs },
    });
  });

  it("commits exactly one owner save at a given revision", async () => {
    const scene = { elements: [] };
    const payload = { title: "QA", baseRevision: 0, scene, assetRefs: [] };
    expect(await request("PUT", "alice", { body: payload })).toMatchObject({
      status: 201,
      body: { revision: 1 },
    });

    const titles = ["First edit", "Second edit"];
    const results = await Promise.all(
      titles.map((title) =>
        request("PUT", "alice", {
          body: { ...payload, title, baseRevision: 1 },
        }),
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

  it("lets two owners create and edit the same document ID independently", async () => {
    const path = "/documents/shared-id";
    const alice = {
      title: "Alice draft",
      baseRevision: 0,
      scene: { elements: [{ id: "alice-rectangle" }] },
      assetRefs: [
        { ownerUid: "alice", documentId: "shared-id", assetId: "alice-image" },
      ],
    };
    const bob = {
      title: "Bob draft",
      baseRevision: 0,
      scene: { elements: [{ id: "bob-ellipse" }] },
      assetRefs: [
        { ownerUid: "bob", documentId: "shared-id", assetId: "bob-image" },
      ],
    };
    for (const [uid, fileId, byte] of [
      ["alice", "alice-image", 1],
      ["bob", "bob-image", 2],
    ] as const) {
      expect(
        await request("PUT", uid, {
          path: `${path}/assets/${fileId}`,
          body: Buffer.from([byte]),
        }),
      ).toMatchObject({ status: 204 });
    }
    expect(await request("PUT", "alice", { path, body: alice })).toMatchObject({
      status: 201,
      body: { revision: 1 },
    });

    for (const path of ["/documents/shared-id", "/documents/missing"]) {
      const missing = { status: 404, body: { code: "document-not-found" } };
      expect(await request("GET", "bob", { path })).toEqual(missing);
      expect(
        await request("PUT", "bob", {
          path,
          body: {
            title: "Update",
            baseRevision: 1,
            scene: bob.scene,
            assetRefs: [],
          },
        }),
      ).toEqual(missing);
      expect(
        await request("GET", "bob", { path: `${path}/assets/alice-image` }),
      ).toEqual({ status: 404, body: { code: "attachment-not-found" } });
    }

    expect(await request("PUT", "bob", { path, body: bob })).toMatchObject({
      status: 201,
      body: { revision: 1 },
    });
    const editedBob = { ...bob, title: "Bob edit", baseRevision: 1 };
    expect(
      await request("PUT", "bob", { path, body: editedBob }),
    ).toMatchObject({
      status: 200,
      body: { revision: 2 },
    });
    for (const [ownerUid, revision, { title, scene, assetRefs }] of [
      ["alice", 1, alice],
      ["bob", 2, editedBob],
    ] as const) {
      expect(await request("GET", ownerUid, { path })).toMatchObject({
        status: 200,
        body: { id: "shared-id", ownerUid, revision, title, scene, assetRefs },
      });
    }
  });
});

// @vitest-environment node
import { handleRequest } from "../src/app.ts";
import { MAX_FILE_BYTES } from "../src/attachmentStorage.ts";

import { dockerAvailable, startEmptyDatabase } from "./harness.ts";

let database: Awaited<ReturnType<typeof startEmptyDatabase>>;

const request = (
  method: string,
  uid: string | undefined,
  {
    path = "/documents/qa-doc",
    body,
  }: {
    readonly path?: string;
    readonly body?: unknown;
  } = {},
) =>
  handleRequest(
    { method, path, authorization: uid && `Bearer ${uid}`, body },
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

  beforeEach(async () => {
    await database.reset();
  });

  afterAll(async () => {
    await database?.stop();
  }, 60_000);

  it("requires authentication for listing and deleting and rejects unsupported collection methods", async () => {
    const unauthenticated = {
      status: 401,
      body: { code: "unauthenticated" },
    };
    expect(await request("GET", undefined, { path: "/documents" })).toEqual(
      unauthenticated,
    );
    expect(await request("DELETE", undefined)).toEqual(unauthenticated);
    expect(await request("PUT", "alice", { path: "/documents" })).toEqual({
      status: 405,
      body: { code: "method-not-allowed" },
    });
  });

  it("lists only owner metadata, newest first with ascending ID ties", async () => {
    const assetRefs = [
      { ownerUid: "alice", documentId: "z-shared", assetId: "image" },
    ];
    expect(
      await request("PUT", "alice", {
        path: "/documents/z-shared/assets/image",
        body: Buffer.from([42]),
      }),
    ).toMatchObject({ status: 204 });

    const alice = [
      { id: "b-tie", title: "Tie B", updatedAt: 1700000000000, assetRefs: [] },
      { id: "a-tie", title: "Tie A", updatedAt: 1700000000000, assetRefs: [] },
      { id: "z-shared", title: "Newest", updatedAt: 1700000000100, assetRefs },
    ].map((row) => ({ ...row, ownerUid: "alice", revision: 1 }));
    const bob = {
      id: "z-shared",
      ownerUid: "bob",
      title: "Bob's own scene",
      revision: 1,
      updatedAt: 1700000000200,
      assetRefs: [],
    };
    for (const row of [...alice, bob]) {
      const { id, ownerUid, title, updatedAt, assetRefs } = row;
      expect(
        await request("PUT", ownerUid, {
          path: `/documents/${id}`,
          body: {
            title,
            baseRevision: 0,
            scene: { elements: [{ id: `${ownerUid}-private` }] },
            assetRefs,
          },
        }),
      ).toMatchObject({ status: 201 });
      await database.pool.query(
        "update documents set updated_at = $1 where owner_uid = $2 and id = $3",
        [updatedAt, ownerUid, id],
      );
    }
    const [tieB, tieA, newest] = alice;
    for (const [uid, documents] of [
      ["alice", [newest, tieA, tieB]],
      ["bob", [bob]],
      ["no-documents", []],
    ] as const) {
      expect(await request("GET", uid, { path: "/documents" })).toEqual({
        status: 200,
        body: { documents },
      });
    }
  });

  it("deletes the owner's document and attachment scope without affecting another owner", async () => {
    const path = "/documents/cleanup";
    const assetPath = `${path}/assets/image`;
    const missing = { status: 404, body: { code: "document-not-found" } };
    const saveWithImage = (ownerUid: string) =>
      request("PUT", ownerUid, {
        path,
        body: {
          title: ownerUid,
          baseRevision: 0,
          scene: { elements: [{ id: "image" }] },
          assetRefs: [{ ownerUid, documentId: "cleanup", assetId: "image" }],
        },
      });

    expect(
      await request("PUT", "alice", {
        path: assetPath,
        body: Buffer.from([1]),
      }),
    ).toMatchObject({ status: 204 });
    expect(await saveWithImage("alice")).toMatchObject({ status: 201 });
    expect(await request("DELETE", "bob", { path })).toEqual(missing);
    expect(
      await request("DELETE", "bob", { path: "/documents/missing" }),
    ).toEqual(missing);

    const bobImage = Buffer.from([2]);
    expect(
      await request("PUT", "bob", { path: assetPath, body: bobImage }),
    ).toMatchObject({ status: 204 });
    expect(await saveWithImage("bob")).toMatchObject({ status: 201 });

    const tables = [
      "attachment_refs",
      "attachments",
      "scene_receipts",
      "attachment_resources",
    ] as const;
    const scopeOwners = async () =>
      Promise.all(
        tables.map(async (table) => {
          const { rows } = await database.pool.query<{ owner_uid: string }>(
            `select owner_uid from ${table}
             where kind = 'document' and resource_id = $1 order by owner_uid`,
            ["cleanup"],
          );
          return rows.map(({ owner_uid }) => owner_uid);
        }),
      );
    expect(await scopeOwners()).toEqual(tables.map(() => ["alice", "bob"]));
    expect(await request("DELETE", "alice", { path })).toEqual({
      status: 204,
      body: {},
    });
    expect(await request("GET", "alice", { path: "/documents" })).toEqual({
      status: 200,
      body: { documents: [] },
    });
    expect(await request("GET", "alice", { path })).toEqual(missing);
    expect(await request("DELETE", "alice", { path })).toEqual(missing);
    expect(await request("GET", "alice", { path: assetPath })).toEqual({
      status: 404,
      body: { code: "attachment-not-found" },
    });
    expect(await scopeOwners()).toEqual(tables.map(() => ["bob"]));
    expect(await request("GET", "bob", { path })).toMatchObject({
      status: 200,
      body: { id: "cleanup", ownerUid: "bob" },
    });
    expect(await request("GET", "bob", { path: assetPath })).toEqual({
      status: 200,
      body: bobImage,
    });
  });

  it("immediately restores resource byte quota after deleting a full document", async () => {
    const path = "/documents/full-quota";
    expect(
      await request("PUT", "alice", {
        path,
        body: {
          title: "Quota",
          baseRevision: 0,
          scene: { elements: [] },
          assetRefs: [],
        },
      }),
    ).toMatchObject({ status: 201 });
    const fullFile = Buffer.alloc(MAX_FILE_BYTES, 1);
    const upload = (fileId: string, body: Buffer) =>
      request("PUT", "alice", { path: `${path}/assets/${fileId}`, body });

    // Fill 32 MiB while staying below the file-count limit.
    for (let i = 0; i < 6; i++) {
      expect(await upload(`full-${i}`, fullFile)).toMatchObject({
        status: 204,
      });
    }
    expect(
      await upload("remainder", Buffer.alloc(2 * 1024 ** 2)),
    ).toMatchObject({ status: 204 });
    const extraByte = Buffer.from([42]);
    expect(await upload("extra", extraByte)).toEqual({
      status: 413,
      body: { code: "attachment-quota-exceeded" },
    });
    expect(await request("DELETE", "alice", { path })).toMatchObject({
      status: 204,
    });
    expect(await upload("extra", extraByte)).toEqual({ status: 204, body: {} });
  });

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

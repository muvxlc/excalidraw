import { createHash } from "node:crypto";

import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileId } from "@excalidraw/element/types";
import type { BinaryFileData, DataURL } from "@excalidraw/excalidraw/types";

import { appJotaiStore } from "../app-jotai";
import * as manager from "../data/ownerDocumentManager";
import * as api from "../data/ownerDocumentsApi";
import {
  clearOwnerDraft,
  findLatestOwnerDraftForDocument,
  getOwnerDraftId,
  listOwnerDrafts,
  loadOwnerDraft,
  saveOwnerDraft,
} from "../data/ownerDraftStorage";

import type { OwnerDraft } from "../data/ownerDraftStorage";

const token = vi.hoisted(() =>
  vi.fn<(uid: string) => Promise<string | null>>(),
);
vi.mock("../auth", () => ({ getAuthIdToken: token }));

const ownerUid = "alice";
const fetchWire =
  vi.fn<(path: string, request: RequestInit) => Promise<Response>>();
const state = () => appJotaiStore.get(manager.ownerDocumentStateAtom);
const noContent = () => new Response(null, { status: 204 });
const receipt = (revision: number) =>
  Response.json({ revision, updatedAt: 42 });
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const file = (id: string, payload = png): BinaryFileData => ({
  id: id as FileId,
  mimeType: "image/png",
  dataURL: `data:image/png;base64,${payload}` as DataURL,
  created: 123,
});
const image = (asset: BinaryFileData) =>
  API.createElement({ type: "image", fileId: asset.id, status: "saved" });
const edit = (id: string) => API.createElement({ id, type: "rectangle" });
const scene = (elements = [edit("original")]) => ({
  elements,
  appState: {},
  files: {},
});
const serverDocument = (
  documentId: string,
  revision: number,
  title = "Winner",
) =>
  Response.json({
    id: documentId,
    ownerUid,
    revision,
    title,
    updatedAt: 32,
    assetRefs: [],
    scene: { elements: [], appState: {}, filesMeta: {} },
  });
const keyFor = async (documentId: string) => ({
  ownerUid,
  documentId,
  draftId: await getOwnerDraftId(),
});
const draftFor = async (documentId: string) =>
  loadOwnerDraft(await keyFor(documentId));
const sceneWrites = () =>
  fetchWire.mock.calls.filter(
    ([path, request]) => request.method === "PUT" && !path.includes("/assets/"),
  );
const lastWrite = (): unknown =>
  JSON.parse(String(sceneWrites().at(-1)?.[1].body));
const activeId = () => {
  const id = state().activeDoc?.id;
  if (!id) {
    throw new Error("Expected an active owner document.");
  }
  return id;
};

beforeEach(() => {
  manager.resetOnSignOut();
  manager.setOwnerSaveDebounceMs(500);
  token.mockReset().mockResolvedValue("test-id-token");
  fetchWire
    .mockReset()
    .mockRejectedValue(new Error("Unexpected owner API request."));
  vi.stubGlobal("fetch", fetchWire);
});

afterEach(async () => {
  manager.resetOnSignOut();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const draft of [
    ...(await listOwnerDrafts(ownerUid)),
    ...(await listOwnerDrafts("bob")),
  ]) {
    await clearOwnerDraft(draft);
  }
});

describe("owner document saves at the fetch boundary", () => {
  it("does not publish the scene until the second attachment is acknowledged", async () => {
    const secondArrived = Promise.withResolvers<void>();
    const secondUpload = Promise.withResolvers<Response>();
    const a = file("a");
    const b = file("b");
    const deleted = file("deleted");
    fetchWire.mockImplementation(async (path) => {
      if (path.endsWith("/assets/a")) {
        return noContent();
      }
      if (path.endsWith("/assets/b")) {
        secondArrived.resolve();
        return secondUpload.promise;
      }
      if (path.includes("/assets/")) {
        throw new Error("Unexpected asset.");
      }
      return receipt(1);
    });

    const creating = manager.createDocument({
      ownerUid,
      title: "Two photos",
      elements: [image(a), image(b), { ...image(deleted), isDeleted: true }],
      appState: { scrollX: 99 },
      files: { a, b, deleted },
    });
    await secondArrived.promise;
    const id = activeId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(state().saveStatus).toBe("saving");
    expect(sceneWrites()).toHaveLength(0);
    expect((await draftFor(id))?.files.b).toEqual(b);

    secondUpload.resolve(noContent());
    await creating;
    expect(state()).toMatchObject({
      saveStatus: "saved",
      activeDoc: { revision: 1 },
    });
    expect(sceneWrites()).toHaveLength(1);
    expect(lastWrite()).toMatchObject({
      baseRevision: 0,
      scene: {
        appState: {},
        filesMeta: {
          a: { mimeType: "image/png", created: 123 },
          b: { mimeType: "image/png", created: 123 },
        },
      },
      assetRefs: [
        { ownerUid, documentId: id, assetId: "a" },
        { ownerUid, documentId: id, assetId: "b" },
      ],
    });
    expect(await draftFor(id)).toBeNull();
  });

  it("lets the server reject an over-limit upload, keeps the old revision and saves a replacement", async () => {
    await openEmpty("quota", 7);
    const huge = file(
      "photo",
      Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"),
    );
    fetchWire.mockImplementationOnce(async (_path, init) => {
      expect(init.body).toHaveProperty("byteLength", 5 * 1024 * 1024 + 1);
      return Response.json({ code: "attachment-too-large" }, { status: 413 });
    });
    await manager.handleSceneChange([image(huge)], {}, { photo: huge });
    await manager.flushSave();
    expect(state()).toMatchObject({
      saveStatus: "error",
      activeDoc: { revision: 7 },
    });
    expect(state().statusMessage).toMatch(/server rejected/i);
    expect(sceneWrites()).toHaveLength(0);
    expect((await draftFor("quota"))?.files.photo.dataURL).toBe(huge.dataURL);

    const replacement = file("photo");
    fetchWire
      .mockResolvedValueOnce(noContent())
      .mockResolvedValueOnce(receipt(8));
    await manager.handleSceneChange(
      [image(replacement)],
      {},
      { photo: replacement },
    );
    await manager.retrySave();
    expect(state()).toMatchObject({
      saveStatus: "saved",
      activeDoc: { revision: 8 },
    });
    expect(lastWrite()).toMatchObject({ baseRevision: 7 });
    expect(await draftFor("quota")).toBeNull();
  });

  it("queues an edit during a save and publishes it against the acknowledged revision", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const firstArrived = Promise.withResolvers<void>();
    const firstReceipt = Promise.withResolvers<Response>();
    const nextArrived = Promise.withResolvers<void>();
    const nextReceipt = Promise.withResolvers<Response>();
    fetchWire
      .mockImplementationOnce(async () => {
        firstArrived.resolve();
        return firstReceipt.promise;
      })
      .mockImplementationOnce(async () => {
        nextArrived.resolve();
        return nextReceipt.promise;
      });
    const creating = manager.createDocument({
      ownerUid,
      title: "Serial",
      ...scene(),
    });
    await firstArrived.promise;
    const edited = edit("edited");
    await manager.handleSceneChange([edited], {}, {});
    const flushing = manager.flushSave();
    expect(sceneWrites()).toHaveLength(1);

    firstReceipt.resolve(receipt(1));
    await creating;
    await nextArrived.promise;
    expect(state()).toMatchObject({
      saveStatus: "saving",
      activeDoc: { revision: 1 },
    });
    expect((await draftFor(activeId()))?.baseRevision).toBe(1);
    expect(lastWrite()).toMatchObject({
      baseRevision: 1,
      scene: { elements: [{ id: "edited" }] },
    });
    nextReceipt.resolve(receipt(2));
    await flushing;
    expect(state()).toMatchObject({
      saveStatus: "saved",
      activeDoc: { revision: 2 },
    });
  });

  it("ignores late receipts after switching documents and leaves the earlier recovery draft", async () => {
    await openEmpty("old", 4);
    const arriving = Promise.withResolvers<void>();
    const oldReceipt = Promise.withResolvers<Response>();
    fetchWire.mockImplementationOnce(async () => {
      arriving.resolve();
      return oldReceipt.promise;
    });
    await manager.handleSceneChange([edit("old-offline-edit")], {}, {});
    const saving = manager.flushSave();
    await arriving.promise;
    await openEmpty("new", 9);
    oldReceipt.resolve(receipt(5));
    await saving;
    expect(state()).toMatchObject({
      saveStatus: "saved",
      activeDoc: { id: "new", revision: 9 },
    });
    expect((await draftFor("old"))?.scene.elements.map(({ id }) => id)).toEqual(
      ["old-offline-edit"],
    );
  });

  it("does not let a late document-list response repopulate the signed-out state", async () => {
    const arrived = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    fetchWire.mockImplementationOnce(async () => {
      arrived.resolve();
      return pending.promise;
    });
    const loading = manager.refreshDocuments(ownerUid);
    await arrived.promise;
    manager.resetOnSignOut();
    pending.resolve(
      Response.json({
        documents: [
          {
            id: "private",
            ownerUid,
            title: "Private",
            revision: 1,
            updatedAt: 0,
            assetRefs: [],
          },
        ],
      }),
    );
    expect(await loading).toEqual({ kind: "stale" });
    expect(state()).toMatchObject({
      ownerUid: null,
      mode: "anonymous",
      documents: [],
      documentsLoading: false,
    });
  });

  it("does not create a draft or save when only the viewport and selection changed", async () => {
    await openEmpty("no-op", 3);
    await manager.handleSceneChange(
      [],
      { scrollX: 100, selectedElementIds: { a: true } },
      {},
    );
    await manager.flushSave();
    expect(state().saveStatus).toBe("saved");
    expect(sceneWrites()).toHaveLength(0);
    expect(await draftFor("no-op")).toBeNull();
  });

  it("keeps the draft and never publishes a scene with missing binary data", async () => {
    await openEmpty("missing", 3);
    const missing = image(file("not-loaded"));
    await manager.handleSceneChange([missing], {}, {});
    await manager.flushSave();
    expect(
      fetchWire.mock.calls.map(([, init]) => init.method ?? "GET"),
    ).toEqual(["GET"]);
    expect(state()).toMatchObject({
      saveStatus: "error",
      activeDoc: { revision: 3 },
    });
    expect((await draftFor("missing"))?.scene.elements).toEqual([missing]);
  });
});

async function openEmpty(documentId: string, revision: number) {
  fetchWire.mockResolvedValueOnce(serverDocument(documentId, revision));
  expect(await manager.openDocument({ ownerUid, documentId })).toMatchObject({
    kind: "opened",
    source: "server",
  });
}

async function makeConflict(documentId: string) {
  await openEmpty(documentId, 2);
  const photo = file("photo");
  fetchWire
    .mockResolvedValueOnce(noContent())
    .mockResolvedValueOnce(
      Response.json(
        { code: "stale-revision", currentRevision: 5 },
        { status: 409 },
      ),
    );
  const elements = [image(photo)];
  await manager.handleSceneChange(elements, {}, { photo });
  await manager.flushSave();
  return { elements, photo };
}

describe("409 recovery", () => {
  it("reopens this tab's newer edits as a conflict when the server advanced while away", async () => {
    await openEmpty("restore", 2);
    await manager.handleSceneChange([edit("local-edit")], {}, {});
    manager.resetOnSignOut();
    fetchWire.mockResolvedValueOnce(serverDocument("restore", 4));
    const reopened = await manager.openDocument({
      ownerUid,
      documentId: "restore",
    });
    expect(reopened).toMatchObject({
      kind: "opened",
      source: "draft",
      data: { elements: [{ id: "local-edit" }] },
    });
    expect(state()).toMatchObject({
      saveStatus: "conflict",
      conflict: { baseRevision: 2, currentRevision: 4 },
      activeDoc: { revision: 2 },
    });
    await manager.flushSave();
    expect(sceneWrites()).toHaveLength(0);
  });

  it("retains and updates the isolated draft without retrying the losing revision", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { elements, photo } = await makeConflict("conflict");
    expect(state()).toMatchObject({
      saveStatus: "conflict",
      conflict: {
        documentId: "conflict",
        baseRevision: 2,
        currentRevision: 5,
        draftId: await getOwnerDraftId(),
      },
    });

    await manager.handleSceneChange(
      [...elements, edit("keep-me")],
      {},
      { photo },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await manager.retrySave();
    expect(sceneWrites()).toHaveLength(1);
    expect(state().saveStatus).toBe("conflict");
    expect(await draftFor("conflict")).toMatchObject({
      status: "conflict",
      conflictRevision: 5,
      files: { photo },
      scene: { elements: [elements[0], { id: "keep-me" }] },
    });
  });

  it("detaches conflicting content and files into a separate, editable local copy", async () => {
    const { elements, photo } = await makeConflict("detach");
    expect(await manager.recoverConflictAsLocalCopy()).toEqual({
      elements,
      appState: {},
      files: { photo },
    });
    await manager.handleSceneChange(
      [...elements, edit("offline")],
      {},
      { photo },
    );
    await manager.flushSave();

    expect(state()).toMatchObject({
      mode: "local-copy",
      activeDoc: null,
      conflict: null,
      saveStatus: "dirty",
    });
    const copy = (await listOwnerDrafts(ownerUid)).find(
      ({ status }) => status === "local-copy",
    );
    expect(copy).toMatchObject({
      scene: { elements: [elements[0], { id: "offline" }] },
      files: { photo },
    });
    expect(copy?.documentId).not.toBe("detach");
    expect((await draftFor("detach"))?.status).toBe("conflict");
    expect(sceneWrites()).toHaveLength(1);

    if (!copy) {
      throw new Error("Expected a persisted local copy.");
    }
    manager.resetOnSignOut();
    expect(manager.reopenLocalCopy(copy)).toBeNull();
    fetchWire.mockResolvedValueOnce(Response.json({ documents: [] }));
    await manager.refreshDocuments(ownerUid);
    expect(manager.reopenLocalCopy(copy)).toMatchObject({
      elements: [elements[0], { id: "offline" }],
      files: { photo },
    });
    expect(state()).toMatchObject({ mode: "local-copy", saveStatus: "dirty" });
    await manager.flushSave();
    expect(sceneWrites()).toHaveLength(1);
  });

  it("explicitly discards only this tab's draft and opens the server winner", async () => {
    await makeConflict("latest");
    const draft = await draftFor("latest");
    if (!draft) {
      throw new Error("Expected a conflict draft.");
    }
    await saveOwnerDraft({ ...draft, draftId: "other-tab" });
    fetchWire.mockResolvedValueOnce(serverDocument("latest", 5));

    expect(await manager.openLatestAfterConflict()).toMatchObject({
      kind: "opened",
      source: "server",
      data: { elements: [] },
    });
    expect(await draftFor("latest")).toBeNull();
    expect(
      await loadOwnerDraft({ ...draft, draftId: "other-tab" }),
    ).not.toBeNull();
    expect(state()).toMatchObject({
      saveStatus: "saved",
      conflict: null,
      activeDoc: { title: "Winner", revision: 5 },
    });
    expect(sceneWrites()).toHaveLength(1);
  });
});

it("separates owners, documents, and tabs when loading, listing and clearing drafts", async () => {
  const draft: OwnerDraft = {
    ...(await keyFor("isolated")),
    title: "My tab",
    baseRevision: 2,
    scene: scene(),
    files: {},
    status: "dirty",
    updatedAt: 10,
  };
  const other = {
    ...draft,
    draftId: "tab-b",
    title: "Other tab",
    updatedAt: 11,
  };
  const bob = { ...other, ownerUid: "bob" };
  const next = { ...draft, documentId: "other-doc" };
  await Promise.all([draft, other, bob, next].map(saveOwnerDraft));

  expect(await getOwnerDraftId()).toBe(draft.draftId);
  expect(await loadOwnerDraft(draft)).toEqual(draft);
  expect(await findLatestOwnerDraftForDocument(draft)).toEqual(other);
  await clearOwnerDraft(draft);
  expect(await loadOwnerDraft(draft)).toBeNull();
  expect(await listOwnerDrafts(ownerUid)).toEqual([other, next]);
  expect(await listOwnerDrafts("bob")).toEqual([bob]);
});

it.each([
  ["anonymous", "idle", false, false],
  ["owner", "saved", true, false],
  ["owner", "dirty", true, true],
  ["owner", "saving", true, true],
  ["owner", "error", true, true],
  ["owner", "conflict", true, true],
  ["local-copy", "dirty", true, true],
] as const)(
  "gates anonymous focus sync and unload for %s/%s",
  (mode, saveStatus, block, prevent) => {
    expect(manager.shouldBlockBrowserTabSync({ mode })).toBe(block);
    expect(manager.shouldPreventOwnerUnload({ mode, saveStatus })).toBe(
      prevent,
    );
  },
);

it("round-trips PNG bytes through upload and open with the same SHA-256, MIME, and data URL", async () => {
  const photo = file("png");
  const expectedHash = createHash("sha256")
    .update(Buffer.from(png, "base64"))
    .digest("hex");
  const scope = { ownerUid, documentId: "binary" };
  let uploaded = new Uint8Array(0);
  fetchWire.mockImplementationOnce(async (path, init) => {
    expect(path).toBe("/api/documents/binary/assets/png");
    expect(new Headers(init.headers).get("Authorization")).toBe(
      "Bearer test-id-token",
    );
    if (!(init.body instanceof Uint8Array)) {
      throw new Error("Expected raw Uint8Array upload.");
    }
    uploaded = Uint8Array.from(init.body);
    return noContent();
  });
  expect(await api.putDocumentAsset(scope, photo)).toEqual({
    kind: "uploaded",
  });
  expect(createHash("sha256").update(uploaded).digest("hex")).toBe(
    expectedHash,
  );
  fetchWire
    .mockResolvedValueOnce(
      Response.json({
        id: "binary",
        ownerUid,
        title: "PNG",
        revision: 1,
        updatedAt: 42,
        assetRefs: [{ ...scope, assetId: photo.id }],
        scene: {
          elements: [image(photo)],
          appState: {},
          filesMeta: {
            png: { mimeType: photo.mimeType, created: photo.created },
          },
        },
      }),
    )
    .mockResolvedValueOnce(
      new Response(uploaded, {
        headers: { "Content-Type": "application/octet-stream" },
      }),
    );

  const opened = await manager.openDocument(scope);
  expect(opened).toMatchObject({
    kind: "opened",
    data: { files: { png: photo } },
  });
});

it("UTF-8 encodes the text of a non-base64 data URL", () => {
  expect([
    ...api.dataUrlToBytes("data:image/svg+xml,%E6%97%A5+" as DataURL),
  ]).toEqual([0xe6, 0x97, 0xa5, 0x2b]);
});

it("rejects a malformed success receipt instead of advancing the revision", async () => {
  await openEmpty("bad-receipt", 3);
  fetchWire.mockResolvedValueOnce(
    Response.json({ revision: 4, updatedAt: 42, extra: true }),
  );
  await manager.handleSceneChange([edit("recoverable")], {}, {});
  await manager.flushSave();
  expect(state()).toMatchObject({
    saveStatus: "error",
    activeDoc: { revision: 3 },
  });
  expect((await draftFor("bad-receipt"))?.scene.elements[0]?.id).toBe(
    "recoverable",
  );
});

it("does not send a document request without a token for the requested owner", async () => {
  token.mockResolvedValueOnce(null);
  expect(
    await api.getDocument({ ownerUid: "bob", documentId: "private" }),
  ).toEqual({ kind: "unauthorized", code: "unauthenticated" });
  expect(token).toHaveBeenCalledWith("bob");
  expect(fetchWire).not.toHaveBeenCalled();
});

it("clears the active document and its tab draft after a confirmed deletion", async () => {
  await openEmpty("removed", 3);
  await manager.handleSceneChange([edit("discard-on-delete")], {}, {});
  fetchWire
    .mockResolvedValueOnce(noContent())
    .mockResolvedValueOnce(Response.json({ documents: [] }));

  expect(
    await manager.deleteDocument({ ownerUid, documentId: "removed" }),
  ).toEqual({ kind: "deleted" });
  expect(state()).toMatchObject({
    mode: "anonymous",
    saveStatus: "idle",
    activeDoc: null,
    documents: [],
  });
  expect(await draftFor("removed")).toBeNull();
  expect(
    fetchWire.mock.calls.map(([path, init]) => [path, init.method ?? "GET"]),
  ).toEqual([
    ["/api/documents/removed", "GET"],
    ["/api/documents/removed", "DELETE"],
    ["/api/documents", "GET"],
  ]);
});

import { toBrandedType } from "@excalidraw/common";
import { newImageElement } from "@excalidraw/element";
import { describe, expect, it } from "vitest";

import type { FileId } from "@excalidraw/element/types";
import type { DataURL } from "@excalidraw/excalidraw/types";

import {
  checkDocumentIdAvailable,
  decideDocumentSave,
  getDocumentSaveStatus,
  migrateLegacyScene,
} from "../data/documentContract";

import type { DocumentMetadata } from "../data/documentContract";

const assetA = { documentId: "A", ownerUid: "alice", assetId: "image-1" };
const secondAssetA = { ...assetA, assetId: "image-2" };
const assetB = { documentId: "B", ownerUid: "alice", assetId: "image-1" };
const assetOtherOwner = { ...assetA, ownerUid: "bob" };
const docA: DocumentMetadata = {
  id: "A",
  ownerUid: "alice",
  title: "Floor plan",
  revision: 4,
  updatedAt: 100,
  assetRefs: [],
};
const requestA = {
  id: "A",
  ownerUid: "alice",
  baseRevision: 4,
  assetRefs: [assetA],
};
const expectedSavedA: DocumentMetadata = {
  id: "A",
  ownerUid: "alice",
  title: "Floor plan",
  revision: 5,
  updatedAt: 200,
  assetRefs: [{ documentId: "A", ownerUid: "alice", assetId: "image-1" }],
};

const image = newImageElement({
  type: "image",
  x: 10,
  y: 20,
  width: 24,
  height: 24,
  fileId: toBrandedType<FileId>("legacy-image"),
});
const legacyScene = {
  elements: [
    image,
    { ...image, id: "second-use" },
    {
      ...image,
      id: "deleted-image",
      isDeleted: true,
      fileId: toBrandedType<FileId>("deleted-file"),
    },
    { ...image, id: "uninitialized-image", fileId: null },
  ],
  appState: { viewBackgroundColor: "#aabbcc" },
  files: {
    "legacy-image": {
      id: toBrandedType<FileId>("legacy-image"),
      mimeType: "image/png",
      created: 123,
      dataURL: toBrandedType<DataURL>("data:image/png;base64,AAAA"),
    },
  },
} as const;

describe("document identity", () => {
  const occupiedIds = new Set(["A"]);

  it("accepts an unused document ID", () => {
    expect(checkDocumentIdAvailable("B", occupiedIds)).toStrictEqual({
      kind: "available",
    });
  });

  it("rejects a duplicate document ID", () => {
    expect(checkDocumentIdAvailable("A", occupiedIds)).toStrictEqual({
      kind: "reject",
      code: "duplicate-id",
    });
  });
});

describe("document save compare-and-set", () => {
  it("advances revision 4 to 5 with scoped asset references", () => {
    expect(decideDocumentSave(docA, requestA, 200)).toStrictEqual({
      kind: "apply",
      metadata: expectedSavedA,
    });
  });

  it.each([3, 5])("rejects mismatched base revision %i", (baseRevision) => {
    expect(
      decideDocumentSave(docA, { ...requestA, baseRevision }, 200),
    ).toStrictEqual({
      kind: "stale",
      code: "stale-revision",
      currentRevision: 4,
    });
  });

  it.each([
    ["document", { ...requestA, id: "B", baseRevision: 3 }],
    ["owner", { ...requestA, ownerUid: "bob", baseRevision: 3 }],
  ])("rejects a foreign %s before checking revision", (_, request) => {
    expect(decideDocumentSave(docA, request, 200)).toStrictEqual({
      kind: "foreign",
      code: "foreign-document",
    });
  });

  it.each([assetB, assetOtherOwner])(
    "rejects asset from scope $ownerUid/$documentId",
    (assetRef) => {
      expect(
        decideDocumentSave(docA, { ...requestA, assetRefs: [assetRef] }, 200),
      ).toStrictEqual({ kind: "reject", code: "foreign-asset-ref", assetRef });
    },
  );

  it("rejects a revision increment that would exceed the safe integer range", () => {
    const revision = Number.MAX_SAFE_INTEGER;
    expect(
      decideDocumentSave(
        { ...docA, revision },
        { ...requestA, baseRevision: revision },
        200,
      ),
    ).toStrictEqual({ kind: "reject", code: "revision-exhausted" });
  });
});

describe("document save acknowledgement", () => {
  const metadata = {
    ...expectedSavedA,
    assetRefs: [assetA, secondAssetA],
  };

  it("marks a committed scene with all assets saved", () => {
    expect(
      getDocumentSaveStatus(metadata, {
        sceneCommitted: true,
        committedAssets: [secondAssetA, assetA],
      }),
    ).toStrictEqual({ kind: "saved" });
  });

  it("keeps local recovery when a required asset belongs to another document", () => {
    expect(
      getDocumentSaveStatus(
        { ...metadata, assetRefs: [assetA, assetB] },
        { sceneCommitted: true, committedAssets: [assetA, assetB] },
      ),
    ).toStrictEqual({ kind: "dirty", retainLocalRecovery: true });
  });

  it.each([
    ["missing scene commit", false, [assetA, secondAssetA]],
    ["missing asset commit", true, [secondAssetA]],
    ["asset from another document", true, [assetB, secondAssetA]],
    ["asset from another owner", true, [assetOtherOwner, secondAssetA]],
  ])("keeps local recovery for %s", (_, sceneCommitted, committedAssets) => {
    expect(
      getDocumentSaveStatus(metadata, {
        sceneCommitted,
        committedAssets,
      }),
    ).toStrictEqual({ kind: "dirty", retainLocalRecovery: true });
  });
});

describe("legacy anonymous scene migration", () => {
  it("maps scene data to a recoverable untitled document with one reference per live file", () => {
    const sceneBeforeMigration = structuredClone(legacyScene);
    expect(
      migrateLegacyScene(legacyScene, {
        id: "B",
        updatedAt: 300,
        occupiedIds: new Set(["A"]),
      }),
    ).toStrictEqual({
      kind: "recoverable",
      metadata: {
        id: "B",
        ownerUid: null,
        title: "Untitled",
        revision: 0,
        updatedAt: 300,
        assetRefs: [
          { documentId: "B", ownerUid: null, assetId: "legacy-image" },
        ],
      },
      scene: sceneBeforeMigration,
    });
  });

  it("rejects migration into an occupied ID", () => {
    expect(
      migrateLegacyScene(legacyScene, {
        id: "A",
        updatedAt: 300,
        occupiedIds: new Set(["A"]),
      }),
    ).toStrictEqual({ kind: "reject", code: "migration-collision" });
  });
});

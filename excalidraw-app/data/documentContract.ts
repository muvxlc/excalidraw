import type { ImportedDataState } from "@excalidraw/excalidraw/data/types";

/**
 * Account documents are owner-only and the trusted server must authorize every
 * read and write. The server can read documents and assets: they are not E2EE.
 * Anonymous room links retain their separate, client-side E2EE model.
 * Document identity and ownership live outside the portable scene schema.
 */
type DocumentScope = {
  readonly id: string;
  /** Null denotes browser-local anonymous ownership. */
  readonly ownerUid: string | null;
};

/**
 * An asset is scoped by owner and document even if its portable file ID is
 * reused elsewhere. GC may only collect assets unreferenced by the owning
 * document's saved scene and recovery data, regardless of the active document.
 */
export type DocumentAssetRef = {
  readonly documentId: DocumentScope["id"];
  readonly ownerUid: DocumentScope["ownerUid"];
  readonly assetId: string;
};

export type DocumentMetadata = DocumentScope & {
  readonly title: string;
  /** Nonnegative safe integer. Zero is the initial revision. */
  readonly revision: number;
  /** Epoch milliseconds supplied by the caller. */
  readonly updatedAt: number;
  readonly assetRefs: readonly DocumentAssetRef[];
};

type DocumentSaveRequest = {
  readonly id: DocumentScope["id"];
  /** Authenticated UID from the trusted server, never from the request body. */
  readonly ownerUid: string;
  readonly baseRevision: number;
  readonly assetRefs: readonly DocumentAssetRef[];
};

type DocumentSaveDecision =
  | { readonly kind: "apply"; readonly metadata: DocumentMetadata }
  | { readonly kind: "foreign"; readonly code: "foreign-document" }
  | {
      readonly kind: "stale";
      readonly code: "stale-revision";
      readonly currentRevision: number;
    }
  | {
      readonly kind: "reject";
      readonly code: "foreign-asset-ref";
      readonly assetRef: DocumentAssetRef;
    }
  | { readonly kind: "reject"; readonly code: "revision-exhausted" };

const isDocumentAsset = (scope: DocumentScope, assetRef: DocumentAssetRef) =>
  scope.id === assetRef.documentId && scope.ownerUid === assetRef.ownerUid;

export const checkDocumentIdAvailable = (
  id: DocumentScope["id"],
  occupiedIds: ReadonlySet<DocumentScope["id"]>,
):
  | { readonly kind: "available" }
  | { readonly kind: "reject"; readonly code: "duplicate-id" } =>
  occupiedIds.has(id)
    ? { kind: "reject", code: "duplicate-id" }
    : { kind: "available" };

/**
 * Use the authoritative metadata and commit the decision atomically with the
 * scene. A matching revision from another document or owner cannot apply.
 * Any revision mismatch, including a future base, is a stale write.
 */
export const decideDocumentSave = (
  current: DocumentMetadata,
  request: DocumentSaveRequest,
  updatedAt: DocumentMetadata["updatedAt"],
): DocumentSaveDecision => {
  if (current.id !== request.id || current.ownerUid !== request.ownerUid) {
    return { kind: "foreign", code: "foreign-document" };
  }

  if (current.revision !== request.baseRevision) {
    return {
      kind: "stale",
      code: "stale-revision",
      currentRevision: current.revision,
    };
  }

  const foreignAsset = request.assetRefs.find(
    (assetRef) => !isDocumentAsset(current, assetRef),
  );
  if (foreignAsset) {
    return {
      kind: "reject",
      code: "foreign-asset-ref",
      assetRef: foreignAsset,
    };
  }

  if (current.revision === Number.MAX_SAFE_INTEGER) {
    return { kind: "reject", code: "revision-exhausted" };
  }

  return {
    kind: "apply",
    metadata: {
      ...current,
      revision: current.revision + 1,
      updatedAt,
      assetRefs: [...request.assetRefs],
    },
  };
};

/**
 * A save needs a durable scene commit and acknowledgement of every referenced
 * asset. The caller binds acknowledgements to the same save attempt and asset
 * versions, and applies the result only to the edit snapshot that was saved.
 * A failed or partial save stays dirty and retains local recovery.
 */
export const getDocumentSaveStatus = (
  metadata: DocumentMetadata,
  acknowledgement: {
    readonly sceneCommitted: boolean;
    readonly committedAssets: readonly DocumentAssetRef[];
  },
):
  | { readonly kind: "saved" }
  | { readonly kind: "dirty"; readonly retainLocalRecovery: true } => {
  const committedIds = new Set(
    acknowledgement.committedAssets
      .filter((assetRef) => isDocumentAsset(metadata, assetRef))
      .map((assetRef) => assetRef.assetId),
  );
  return acknowledgement.sceneCommitted &&
    metadata.assetRefs.every(
      // a required ref from another owner or document is never durably
      // acknowledged, even when a same-id receipt exists in this scope
      (assetRef) =>
        isDocumentAsset(metadata, assetRef) &&
        committedIds.has(assetRef.assetId),
    )
    ? { kind: "saved" }
    : { kind: "dirty", retainLocalRecovery: true };
};

type LegacyScene = Readonly<
  Pick<ImportedDataState, "elements" | "appState" | "files" | "fonts">
>;

/**
 * Build a browser-local recovery copy. Persist it and its assets before any
 * separate cleanup of legacy storage. A collision or failure leaves the legacy
 * source available for rollback. Login never claims or uploads this copy.
 * Image bytes come from legacy file storage, while fonts stay in the payload.
 */
export const migrateLegacyScene = (
  scene: LegacyScene,
  target: {
    readonly id: DocumentScope["id"];
    readonly updatedAt: DocumentMetadata["updatedAt"];
    readonly occupiedIds: ReadonlySet<DocumentScope["id"]>;
  },
):
  | {
      readonly kind: "recoverable";
      readonly metadata: DocumentMetadata & { readonly ownerUid: null };
      readonly scene: LegacyScene;
    }
  | { readonly kind: "reject"; readonly code: "migration-collision" } => {
  if (
    checkDocumentIdAvailable(target.id, target.occupiedIds).kind === "reject"
  ) {
    return { kind: "reject", code: "migration-collision" };
  }

  const fileIds = new Set<string>();
  for (const element of scene.elements ?? []) {
    if (element.type === "image" && !element.isDeleted && element.fileId) {
      fileIds.add(element.fileId);
    }
  }

  return {
    kind: "recoverable",
    metadata: {
      id: target.id,
      ownerUid: null,
      title: "Untitled",
      revision: 0,
      updatedAt: target.updatedAt,
      assetRefs: Array.from(fileIds, (assetId) => ({
        documentId: target.id,
        ownerUid: null,
        assetId,
      })),
    },
    scene,
  };
};

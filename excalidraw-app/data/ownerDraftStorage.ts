import { clearAppStateForDatabase } from "@excalidraw/excalidraw/appState";
import { createStore, del, entries, get, set } from "idb-keyval";

import type { BinaryFiles } from "@excalidraw/excalidraw/types";

import type {
  OwnerDocumentScope,
  OwnerDocumentSummary,
  OwnerScene,
} from "./ownerDocumentsApi";

export type OwnerEditorData = OwnerScene & { readonly files: BinaryFiles };
export type OwnerDraftKey = OwnerDocumentScope & { readonly draftId: string };
export type OwnerDraft = OwnerDraftKey & {
  readonly title: string;
  readonly baseRevision: number;
  readonly scene: OwnerScene;
  readonly files: BinaryFiles;
  readonly updatedAt: number;
  readonly status: "dirty" | "conflict" | "local-copy";
  readonly conflictRevision?: number;
};

const sessionKey = "excalidraw-owner-draft-id";
const unavailable = (error: unknown) =>
  error instanceof DOMException &&
  ["SecurityError", "InvalidStateError", "NotSupportedError"].includes(
    error.name,
  );
export const newOwnerDocumentId = () => crypto.randomUUID();
let tabId: Promise<string> | undefined;

const claimDraftId = async (id: string) => {
  if (!navigator.locks) {
    return id;
  }
  // sessionStorage can be cloned by a tab opener. Only one live page may use
  // the inherited ID; the browser releases the lock on page termination.
  const locks = navigator.locks;
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  void locks
    .request(
      `excalidraw-owner-draft:${id}`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) {
          resolve(await claimDraftId(newOwnerDocumentId()));
          return;
        }
        resolve(id);
        await new Promise<void>(() => {});
      },
    )
    .catch(reject);
  return promise;
};

export const getOwnerDraftId = (): Promise<string> =>
  (tabId ??= (async () => {
    if (typeof window === "undefined") {
      return newOwnerDocumentId();
    }
    try {
      const storage = window.sessionStorage;
      const stored = storage.getItem(sessionKey);
      const id = await claimDraftId(stored || newOwnerDocumentId());
      storage.setItem(sessionKey, id);
      return id;
    } catch (error) {
      if (unavailable(error)) {
        return newOwnerDocumentId();
      }
      throw error;
    }
  })());

export const ownerDocumentKey = ({
  ownerUid,
  documentId,
}: OwnerDocumentScope) => `${ownerUid}::${documentId}`;
const draftKey = (draft: OwnerDraftKey) =>
  `${ownerDocumentKey(draft)}::${draft.draftId}`;
const memory = new Map<string, OwnerDraft>();
let store: ReturnType<typeof createStore> | undefined;
let memoryOnly = false;
let pending = Promise.resolve();

const access = <T>(
  indexed: (store: ReturnType<typeof createStore>) => Promise<T>,
  fallback: () => T,
) => {
  const result = pending.then(async () => {
    if (!memoryOnly && typeof indexedDB !== "undefined") {
      try {
        store ??= createStore("excalidraw-owner-drafts-db", "drafts-store");
        return await indexed(store);
      } catch (error) {
        if (!unavailable(error)) {
          throw error;
        }
        memoryOnly = true;
      }
    }
    return fallback();
  });
  // Keep later operations usable; the original rejection reaches its caller.
  pending = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};

export const saveOwnerDraft = (draft: OwnerDraft) => {
  const snapshot = structuredClone(draft);
  const key = draftKey(snapshot);
  return access(
    (db) => set(key, snapshot, db),
    () => {
      memory.set(key, snapshot);
    },
  );
};

export const loadOwnerDraft = (
  scope: OwnerDraftKey,
): Promise<OwnerDraft | null> => {
  const key = draftKey(scope);
  return access(
    async (db) => (await get<OwnerDraft>(key, db)) ?? null,
    () => structuredClone(memory.get(key) ?? null),
  );
};

export const clearOwnerDraft = (scope: OwnerDraftKey) => {
  const key = draftKey(scope);
  return access(
    (db) => del(key, db),
    () => {
      memory.delete(key);
    },
  );
};

export const listOwnerDrafts = async (
  ownerUid: string,
  documentId?: string,
) => {
  const drafts = await access(
    async (db) =>
      (await entries<string, OwnerDraft>(db)).map(([, value]) => value),
    () => structuredClone([...memory.values()]),
  );
  return drafts
    .filter(
      (draft) =>
        draft.ownerUid === ownerUid &&
        (documentId === undefined || draft.documentId === documentId),
    )
    .sort(
      (a, b) => b.updatedAt - a.updatedAt || a.draftId.localeCompare(b.draftId),
    );
};

export const findLatestOwnerDraftForDocument = async (
  scope: OwnerDocumentScope,
) => (await listOwnerDrafts(scope.ownerUid, scope.documentId))[0] ?? null;

export const draftKeyFor = async (
  scope: OwnerDocumentScope,
): Promise<OwnerDraftKey> => ({ ...scope, draftId: await getOwnerDraftId() });

export const scopeOf = (doc: OwnerDocumentSummary): OwnerDocumentScope => ({
  ownerUid: doc.ownerUid,
  documentId: doc.id,
});

export const getOwnerDraftConflict = (
  doc: OwnerDocumentSummary,
  draft: OwnerDraft | undefined,
) =>
  draft &&
  (draft.conflictRevision !== undefined || draft.baseRevision !== doc.revision)
    ? {
        ...scopeOf(doc),
        draftId: draft.draftId,
        baseRevision: draft.baseRevision,
        currentRevision: doc.revision,
      }
    : null;

export const persistEditorDraft = async (
  data: OwnerEditorData,
  target: {
    readonly activeDoc: OwnerDocumentSummary | null;
    readonly localCopy: OwnerDraftKey | null;
    readonly conflictRevision?: number;
  },
) => {
  const { activeDoc, localCopy, conflictRevision } = target;
  const key =
    localCopy ?? (activeDoc && (await draftKeyFor(scopeOf(activeDoc))));
  if (!key) {
    return;
  }
  const { files, ...scene } = data;
  await saveOwnerDraft({
    ...key,
    scene,
    files,
    title: activeDoc?.title ?? "Recovered local copy",
    baseRevision: activeDoc?.revision ?? 0,
    updatedAt: Date.now(),
    status: activeDoc
      ? conflictRevision === undefined
        ? "dirty"
        : "conflict"
      : "local-copy",
    ...(conflictRevision !== undefined ? { conflictRevision } : {}),
  });
};

export const referencedOwnerFileIds = (elements: OwnerScene["elements"]) => [
  ...new Set(
    elements.flatMap((el) =>
      el.type === "image" && !el.isDeleted && el.fileId ? [el.fileId] : [],
    ),
  ),
];

export const captureOwnerScene = ({
  elements,
  appState,
  files,
}: OwnerEditorData): OwnerEditorData =>
  structuredClone({
    elements,
    appState: clearAppStateForDatabase(appState),
    files,
  });

export const ownerSceneFingerprint = ({ elements, appState }: OwnerScene) =>
  JSON.stringify(
    [elements, clearAppStateForDatabase(appState)],
    (_key, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) =>
              a < b ? -1 : Number(a > b),
            ),
          )
        : value,
  );

export const sameOwnerFiles = (
  oldFiles: BinaryFiles,
  data: OwnerEditorData,
  all: boolean,
) =>
  (!all || Object.keys(data.files).length === Object.keys(oldFiles).length) &&
  (all ? Object.keys(data.files) : referencedOwnerFileIds(data.elements)).every(
    (id) => {
      const a = oldFiles[id];
      const b = data.files[id];
      return (
        a?.dataURL === b?.dataURL &&
        a?.mimeType === b?.mimeType &&
        a?.created === b?.created
      );
    },
  );

import { appJotaiStore, atom } from "../app-jotai";

import { getDocumentSaveStatus } from "./documentContract";
import * as api from "./ownerDocumentsApi";
import {
  captureOwnerScene,
  clearOwnerDraft,
  draftKeyFor,
  getOwnerDraftConflict,
  loadOwnerDraft,
  newOwnerDocumentId,
  ownerDocumentKey,
  ownerSceneFingerprint,
  persistEditorDraft,
  referencedOwnerFileIds,
  sameOwnerFiles,
  scopeOf,
} from "./ownerDraftStorage";

import type {
  OwnerDraft,
  OwnerDraftKey,
  OwnerEditorData,
} from "./ownerDraftStorage";
import type {
  OwnerDocumentScope,
  OwnerDocumentSummary,
} from "./ownerDocumentsApi";

export type OwnerDocumentState = {
  readonly mode: "anonymous" | "owner" | "local-copy";
  readonly ownerUid: string | null;
  readonly activeDoc: OwnerDocumentSummary | null;
  readonly saveStatus:
    | "idle"
    | "dirty"
    | "saving"
    | "saved"
    | "error"
    | "conflict";
  readonly statusMessage: string | null;
  readonly conflict:
    | (OwnerDraftKey & {
        readonly baseRevision: number;
        readonly currentRevision: number;
      })
    | null;
  readonly documents: readonly OwnerDocumentSummary[];
  readonly documentsLoading: boolean;
  readonly documentsError: string | null;
};
const initial: OwnerDocumentState = {
  mode: "anonymous",
  ownerUid: null,
  activeDoc: null,
  saveStatus: "idle",
  statusMessage: null,
  conflict: null,
  documents: [],
  documentsLoading: false,
  documentsError: null,
};
export const ownerDocumentStateAtom = atom(initial);
export const shouldBlockBrowserTabSync = ({
  mode,
}: Pick<OwnerDocumentState, "mode">) =>
  mode === "owner" || mode === "local-copy";
export const shouldPreventOwnerUnload = ({
  mode,
  saveStatus,
}: Pick<OwnerDocumentState, "mode" | "saveStatus">) =>
  (mode === "owner" && saveStatus !== "idle" && saveStatus !== "saved") ||
  (mode === "local-copy" && saveStatus === "dirty");

type NewOwnerDocument = OwnerEditorData & {
  readonly ownerUid: string;
  readonly title: string;
};
const state = () => appJotaiStore.get(ownerDocumentStateAtom);
const patch = (update: Partial<OwnerDocumentState>) =>
  appJotaiStore.set(ownerDocumentStateAtom, (prior) => ({
    ...prior,
    ...update,
  }));
let sessionEpoch = 0;
let editSeq = 0;
let listSeq = 0;
let debounceMs = 500;
let opening = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let editor: OwnerEditorData | null = null;
let fingerprint = "";
let localCopy: OwnerDraftKey | null = null;
const acknowledged = new Map<string, string>();
const writing = new Map<string, Promise<void>>();
const deleting = new Set<string>();
const stale = { kind: "stale" } as const;
const cancel = () => clearTimeout(timer);
const current = (epoch: number, ownerUid: string) =>
  sessionEpoch === epoch && state().ownerUid === ownerUid;
const transition = (ownerUid: string | null) => {
  const epoch = ++sessionEpoch;
  cancel();
  opening = false;
  if (state().ownerUid !== ownerUid) {
    editor = null;
    localCopy = null;
    acknowledged.clear();
    appJotaiStore.set(ownerDocumentStateAtom, { ...initial, ownerUid });
  } else {
    patch({ documentsLoading: false });
  }
  return epoch;
};
export const resetOnSignOut = () => {
  transition(null);
};
export const setOwnerSaveDebounceMs = (ms: number) => {
  debounceMs = ms;
};

const { ownerApiErrorMessage: message } = api;
const fail = (statusMessage: string) =>
  patch({ saveStatus: "error", statusMessage });
const retain = () => {
  const epoch = sessionEpoch;
  const { activeDoc, conflict } = state();
  return (
    editor &&
    persistEditorDraft(editor, {
      activeDoc,
      localCopy,
      conflictRevision: conflict?.currentRevision,
    }).catch(() => {
      if (epoch === sessionEpoch) {
        patch({ statusMessage: "Could not store local recovery data." });
      }
    })
  );
};
const schedule = () => {
  cancel();
  timer = setTimeout(() => void flushSave(), debounceMs);
};

export const refreshDocuments = async (ownerUid: string) => {
  const epoch =
    state().ownerUid === ownerUid ? sessionEpoch : transition(ownerUid);
  const request = ++listSeq;
  patch({ documentsLoading: true, documentsError: null });
  const result = await api.listDocuments(ownerUid);
  if (!current(epoch, ownerUid) || request !== listSeq) {
    return stale;
  }
  patch(
    result.kind === "ok"
      ? { documentsLoading: false, documents: result.documents }
      : { documentsLoading: false, documentsError: message(result) },
  );
  return result;
};
const activate = (
  doc: OwnerDocumentSummary,
  data: OwnerEditorData,
  draft?: OwnerDraft,
  draftId?: string,
) => {
  const conflict = getOwnerDraftConflict(doc, draft);
  acknowledged.clear();
  for (const { assetId } of doc.assetRefs) {
    if (data.files[assetId]) {
      acknowledged.set(assetId, data.files[assetId].dataURL);
    }
  }
  localCopy = null;
  editor = captureOwnerScene(
    draft ? { ...draft.scene, files: draft.files } : data,
  );
  fingerprint = ownerSceneFingerprint(editor);
  patch({
    mode: "owner",
    activeDoc: draft
      ? { ...doc, title: draft.title, revision: draft.baseRevision }
      : doc,
    saveStatus: conflict
      ? "conflict"
      : draft || !doc.revision
      ? "dirty"
      : "saved",
    conflict,
    statusMessage: conflict
      ? message({ kind: "conflict", code: "", currentRevision: doc.revision })
      : null,
  });
  return {
    kind: "opened" as const,
    data: structuredClone(editor),
    source: draft ? ("draft" as const) : ("server" as const),
    draftId,
  };
};
const open = async (scope: OwnerDocumentScope, discard?: OwnerDraftKey) => {
  if (deleting.has(ownerDocumentKey(scope))) {
    return stale;
  }
  const epoch = transition(scope.ownerUid);
  opening = true;
  const live = () => current(epoch, scope.ownerUid);
  try {
    await writing.get(ownerDocumentKey(scope));
    const key = await draftKeyFor(scope);
    if (!live()) {
      return stale;
    }
    const result = await api.getDocument(scope);
    if (!live()) {
      return stale;
    }
    if (result.kind !== "ok") {
      const draft =
        discard || result.kind !== "not-found"
          ? null
          : await loadOwnerDraft(key);
      if (!live()) {
        return stale;
      }
      if (result.kind === "not-found" && draft?.baseRevision === 0) {
        return activate(
          {
            id: scope.documentId,
            ownerUid: scope.ownerUid,
            title: draft.title,
            revision: 0,
            updatedAt: draft.updatedAt,
            assetRefs: [],
          },
          { elements: [], appState: {}, files: {} },
          draft,
          key.draftId,
        );
      }
      patch({ statusMessage: message(result) });
      return result;
    }
    const { scene, ...doc } = result.document;
    const assets = await api.downloadOwnerFiles(result.document);
    if (!live()) {
      return stale;
    }
    if (assets.kind !== "ok") {
      patch({ statusMessage: message(assets) });
      return assets;
    }
    const draft = discard ? null : await loadOwnerDraft(key);
    if (!live()) {
      return stale;
    }
    const clearing = discard && clearOwnerDraft(discard);
    const opened = activate(
      doc,
      {
        elements: scene.elements,
        appState: scene.appState,
        files: assets.files,
      },
      draft ?? undefined,
      key.draftId,
    );
    await clearing;
    return live() ? opened : stale;
  } finally {
    if (live()) {
      opening = false;
      if (state().saveStatus === "saving") {
        patch({ saveStatus: "dirty" });
      }
    }
  }
};
export const openDocument = (scope: OwnerDocumentScope) => open(scope);
const runSave = async (
  doc: OwnerDocumentSummary,
  data: OwnerEditorData,
  live: () => boolean,
) => {
  const seq = editSeq;
  const scope = scopeOf(doc);
  const key = await draftKeyFor(scope);
  if (!live()) {
    return;
  }
  const write = api.prepareOwnerWrite(
    doc,
    data,
    referencedOwnerFileIds(data.elements),
  );
  if (!write) {
    fail(message({ kind: "missing-attachment", code: "missing-attachment" }));
    return;
  }
  for (const file of write.files) {
    if (acknowledged.get(file.id) === file.dataURL) {
      continue;
    }
    const asset = await api.putDocumentAsset(scope, file);
    if (!live()) {
      return;
    }
    if (asset.kind !== "uploaded") {
      fail(message(asset));
      return;
    }
  }
  const result = await api.putDocument(scope, write.payload);
  if (!live()) {
    return;
  }
  if (result.kind === "conflict") {
    cancel();
    patch({
      saveStatus: "conflict",
      statusMessage: message(result),
      conflict: {
        ...key,
        baseRevision: doc.revision,
        currentRevision: result.currentRevision,
      },
    });
    await retain();
    return;
  }
  if (result.kind !== "saved") {
    if (result.kind === "missing-attachment") {
      acknowledged.clear();
    }
    fail(message(result));
    return;
  }
  const { assetRefs } = write.payload;
  for (const file of write.files) {
    acknowledged.set(file.id, file.dataURL);
  }
  const saved = {
    ...doc,
    revision: result.revision,
    updatedAt: result.updatedAt,
    assetRefs,
  };
  const done =
    seq === editSeq &&
    getDocumentSaveStatus(saved, {
      sceneCommitted: true,
      committedAssets: assetRefs,
    }).kind === "saved";
  const clearing = done && clearOwnerDraft(key);
  patch({
    activeDoc: { ...saved, title: state().activeDoc?.title ?? doc.title },
    saveStatus: done ? "saved" : "dirty",
  });
  if (done) {
    await clearing;
  } else {
    await retain();
    if (live()) {
      schedule();
    }
  }
};
export const flushSave = async (): Promise<void> => {
  cancel();
  const { activeDoc, saveStatus } = state();
  const data = editor;
  const epoch = sessionEpoch;
  if (
    opening ||
    !activeDoc ||
    !data ||
    !["dirty", "error", "saving"].includes(saveStatus)
  ) {
    return;
  }
  const key = ownerDocumentKey(scopeOf(activeDoc));
  if (deleting.has(key)) {
    return;
  }
  const live = () =>
    current(epoch, activeDoc.ownerUid) &&
    state().activeDoc?.id === activeDoc.id;
  const prior = writing.get(key);
  if (prior) {
    await prior;
    if (live() && state().saveStatus === "dirty") {
      await flushSave();
    }
    return;
  }
  const work = runSave(activeDoc, data, live)
    .catch(() => {
      if (live()) {
        fail("Could not complete the save or update local recovery data.");
      }
    })
    .finally(() => {
      writing.delete(key);
    });
  writing.set(key, work);
  patch({ saveStatus: "saving", statusMessage: null });
  await work;
};
export const retrySave = flushSave;
export const handleSceneChange = (
  elements: OwnerEditorData["elements"],
  appState: OwnerEditorData["appState"],
  files: OwnerEditorData["files"],
) => {
  const { mode, saveStatus } = state();
  if (mode === "anonymous" || !editor) {
    return;
  }
  const data = { elements, appState, files };
  const next = ownerSceneFingerprint(data);
  if (
    next === fingerprint &&
    sameOwnerFiles(editor.files, data, mode === "local-copy")
  ) {
    return;
  }
  editor = captureOwnerScene(data);
  fingerprint = next;
  editSeq++;
  if (saveStatus !== "conflict") {
    patch({ saveStatus: "dirty" });
  }
  if (mode === "owner" && saveStatus !== "conflict" && !opening) {
    schedule();
  }
  return retain();
};
export const createDocument = async ({
  ownerUid,
  title,
  ...data
}: NewOwnerDocument) => {
  const epoch = transition(ownerUid);
  const id = newOwnerDocumentId();
  activate(
    { id, ownerUid, title, revision: 0, updatedAt: Date.now(), assetRefs: [] },
    data,
  );
  await retain();
  if (current(epoch, ownerUid)) {
    await flushSave();
  }
  return current(epoch, ownerUid) ? state().activeDoc : null;
};
export const saveLocalCopyAsNewDocument = createDocument;
export const renameDocument = async (title: string) => {
  const { activeDoc, saveStatus } = state();
  if (!activeDoc || title === activeDoc.title) {
    return;
  }
  editSeq++;
  patch({
    activeDoc: { ...activeDoc, title },
    saveStatus: saveStatus === "conflict" ? "conflict" : "dirty",
  });
  const epoch = sessionEpoch;
  await retain();
  if (epoch === sessionEpoch) {
    await flushSave();
  }
};
export const deleteDocument = async (scope: OwnerDocumentScope) => {
  const epoch = sessionEpoch;
  const key = ownerDocumentKey(scope);
  if (!current(epoch, scope.ownerUid) || deleting.has(key)) {
    return stale;
  }
  deleting.add(key);
  try {
    await writing.get(key);
    if (!current(epoch, scope.ownerUid)) {
      return stale;
    }
    const result = await api.deleteDocument(scope);
    if (!current(epoch, scope.ownerUid)) {
      return stale;
    }
    if (result.kind !== "deleted") {
      return result;
    }
    const draftKey = await draftKeyFor(scope);
    if (!current(epoch, scope.ownerUid)) {
      return stale;
    }
    const clearing = clearOwnerDraft(draftKey);
    if (state().activeDoc?.id === scope.documentId) {
      cancel();
      editor = null;
      patch({
        mode: "anonymous",
        activeDoc: null,
        conflict: null,
        saveStatus: "idle",
        statusMessage: null,
      });
    }
    await clearing;
    if (!current(epoch, scope.ownerUid)) {
      return stale;
    }
    await refreshDocuments(scope.ownerUid);
    return result;
  } finally {
    deleting.delete(key);
  }
};
export const recoverConflictAsLocalCopy = async () => {
  const { conflict } = state();
  if (!conflict || !editor) {
    return null;
  }
  transition(conflict.ownerUid);
  localCopy = {
    ownerUid: conflict.ownerUid,
    documentId: newOwnerDocumentId(),
    draftId: conflict.draftId,
  };
  const data = structuredClone(editor);
  patch({
    mode: "local-copy",
    activeDoc: null,
    conflict: null,
    saveStatus: "dirty",
    statusMessage: "Detached local copy. Save as a new document to publish it.",
  });
  await retain();
  return data;
};
export const openLatestAfterConflict = async () => {
  const { conflict } = state();
  return conflict ? open(conflict, conflict) : stale;
};

export const reopenLocalCopy = (draft: OwnerDraft): OwnerEditorData | null => {
  if (draft.status !== "local-copy" || state().ownerUid !== draft.ownerUid) {
    return null;
  }
  transition(draft.ownerUid);
  localCopy = {
    ownerUid: draft.ownerUid,
    documentId: draft.documentId,
    draftId: draft.draftId,
  };
  editor = captureOwnerScene({ ...draft.scene, files: draft.files });
  fingerprint = ownerSceneFingerprint(editor);
  patch({
    mode: "local-copy",
    activeDoc: null,
    conflict: null,
    saveStatus: "dirty",
    statusMessage: "Detached local copy. Save as a new document to publish it.",
  });
  return structuredClone(editor);
};

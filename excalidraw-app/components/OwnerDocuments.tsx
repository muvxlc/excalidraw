import { CaptureUpdateAction } from "@excalidraw/element";
import { Dialog } from "@excalidraw/excalidraw/components/Dialog";
import { FilledButton } from "@excalidraw/excalidraw/components/FilledButton";
import Stack from "@excalidraw/excalidraw/components/Stack";
import { restoreAppState } from "@excalidraw/excalidraw/data/restore";
import { useEffect, useState } from "react";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { appJotaiStore, atom, useAtom, useAtomValue } from "../app-jotai";
import { authUserAtom } from "../auth";
import * as documents from "../data/ownerDocumentManager";
import { getOwnerDraftId, listOwnerDrafts } from "../data/ownerDraftStorage";
import { ownerApiErrorMessage } from "../data/ownerDocumentsApi";

import type { OwnerDraft, OwnerEditorData } from "../data/ownerDraftStorage";

export const ownerDocumentsOpenAtom = atom(false);

const statuses = {
  idle: "",
  dirty: "Unsaved changes",
  saving: "Saving…",
  saved: "Saved",
  error: "Not saved",
  conflict: "Conflict — unsaved changes",
} as const;

export const OwnerDocuments = ({
  api,
  ownerUid,
}: {
  api: ExcalidrawImperativeAPI;
  ownerUid: string;
}) => {
  const [isOpen, setOpen] = useAtom(ownerDocumentsOpenAtom);
  const state = useAtomValue(documents.ownerDocumentStateAtom);
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [drafts, setDrafts] = useState<readonly OwnerDraft[]>([]);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const active = state.activeDoc;
  const isCurrent = () => appJotaiStore.get(authUserAtom)?.uid === ownerUid;

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    let cancelled = false;
    setError("");
    setDeleteId(null);
    setTitle(active?.title ?? "");
    void Promise.all([
      documents.refreshDocuments(ownerUid),
      listOwnerDrafts(ownerUid),
      getOwnerDraftId(),
    ])
      .then(([, all, tab]) => {
        if (!cancelled) {
          setDrafts(all.filter((draft) => draft.draftId === tab));
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          console.error("Could not load owner documents or drafts", cause);
          setError("Could not load documents or recovery drafts.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, ownerUid, active?.title]);

  const apply = (data?: OwnerEditorData) => {
    api.resetScene({ resetLoadingState: true, resetFiles: true });
    if (data) {
      api.addFiles(Object.values(data.files));
      api.updateScene({
        elements: data.elements,
        appState: restoreAppState(data.appState, api.getAppState()),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      api.setViewport({ target: data.elements, fit: "scale-down" });
    }
  };

  const run = async (action: () => Promise<void>) => {
    setPending(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      console.error("Owner document action failed", cause);
      setError("Could not complete the document action. Try again.");
    } finally {
      setPending(false);
    }
  };

  const open = async (documentId: string) => {
    const result = await documents.openDocument({ ownerUid, documentId });
    if (!isCurrent() || result.kind === "stale") {
      return;
    }
    if (result.kind !== "opened") {
      setError(ownerApiErrorMessage(result));
      return;
    }
    apply(result.data);
    setOpen(false);
  };

  const create = async () => {
    const doc = await documents.createDocument({
      ownerUid,
      title: title.trim() || "Untitled document",
      elements: api.getSceneElementsIncludingDeleted(),
      appState: api.getAppState(),
      files: api.getFiles(),
    });
    if (doc && isCurrent()) {
      setOpen(false);
    }
  };

  if (!isOpen && state.mode === "anonymous") {
    return null;
  }

  return (
    <>
      {state.mode !== "anonymous" && (
        <button
          type="button"
          className="ToolIcon_type_button"
          onClick={() => setOpen(true)}
          data-testid="owner-save-status"
          aria-label="Open documents and save status"
          style={{
            position: "absolute",
            left: "1rem",
            bottom: "4rem",
            zIndex: 2,
            minHeight: 44,
          }}
        >
          <span role="status">{statuses[state.saveStatus]}</span>
        </button>
      )}
      {isOpen && (
        <Dialog
          title="My documents"
          size="small"
          onCloseRequest={() => !pending && setOpen(false)}
        >
          <Stack.Col gap={4}>
            <label className="ExcTextField ExcTextField--fullWidth">
              <span className="ExcTextField__label">Document title</span>
              <div className="ExcTextField__input">
                <input
                  value={title}
                  maxLength={1024}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
            </label>
            {state.mode !== "anonymous" && (
              <div role="status">
                {statuses[state.saveStatus]}
                {state.statusMessage && `: ${state.statusMessage}`}
              </div>
            )}
            {(error || state.documentsError) && (
              <div role="alert">{error || state.documentsError}</div>
            )}
            <FilledButton
              label={
                state.mode === "local-copy"
                  ? "Save as new document"
                  : "Save canvas as new document"
              }
              disabled={pending}
              onClick={() => void run(create)}
            />
            {active && (
              <FilledButton
                label="Rename document"
                disabled={pending || !title.trim()}
                onClick={() =>
                  void run(async () => {
                    await documents.renameDocument(title.trim());
                  })
                }
              />
            )}
            {state.saveStatus === "error" && (
              <FilledButton
                label="Retry save"
                disabled={pending}
                onClick={() => void run(documents.retrySave)}
              />
            )}
            {state.conflict && (
              <>
                <FilledButton
                  label="Recover as local copy"
                  disabled={pending}
                  onClick={() =>
                    void run(async () => {
                      const data = await documents.recoverConflictAsLocalCopy();
                      if (data && isCurrent()) {
                        apply(data);
                        setOpen(false);
                      }
                    })
                  }
                />
                <FilledButton
                  variant="outlined"
                  label="Discard draft and open latest"
                  disabled={pending}
                  onClick={() =>
                    void run(async () => {
                      const outcome = await documents.openLatestAfterConflict();
                      if (outcome.kind === "opened" && isCurrent()) {
                        apply(outcome.data);
                        setOpen(false);
                      } else if (
                        outcome.kind !== "opened" &&
                        outcome.kind !== "stale"
                      ) {
                        setError(ownerApiErrorMessage(outcome));
                      }
                    })
                  }
                />
              </>
            )}
            {state.documentsLoading && (
              <div role="status">Loading documents…</div>
            )}
            {state.documents.map((doc) => (
              <Stack.Row key={doc.id} gap={2}>
                <FilledButton
                  variant="outlined"
                  label={`Open ${doc.title}`}
                  disabled={pending}
                  onClick={() => void run(() => open(doc.id))}
                />
                <FilledButton
                  variant="outlined"
                  label={
                    deleteId === doc.id
                      ? `Confirm delete ${doc.title}`
                      : `Delete ${doc.title}`
                  }
                  disabled={pending}
                  onClick={() => {
                    if (deleteId !== doc.id) {
                      setDeleteId(doc.id);
                      return;
                    }
                    void run(async () => {
                      const result = await documents.deleteDocument({
                        ownerUid,
                        documentId: doc.id,
                      });
                      if (result.kind === "deleted" && isCurrent()) {
                        if (active?.id === doc.id) {
                          apply();
                        }
                        setDeleteId(null);
                      } else if (
                        result.kind !== "deleted" &&
                        result.kind !== "stale"
                      ) {
                        setError(ownerApiErrorMessage(result));
                      }
                    });
                  }}
                />
              </Stack.Row>
            ))}
            {drafts
              .filter(
                (draft) =>
                  draft.status === "local-copy" ||
                  !state.documents.some((doc) => doc.id === draft.documentId),
              )
              .map((draft) => (
                <FilledButton
                  key={draft.documentId}
                  variant="outlined"
                  label={`Resume draft: ${draft.title}`}
                  disabled={pending}
                  onClick={() =>
                    void run(async () => {
                      if (draft.status !== "local-copy") {
                        await open(draft.documentId);
                      } else {
                        const data = documents.reopenLocalCopy(draft);
                        if (data && isCurrent()) {
                          apply(data);
                          setOpen(false);
                        }
                      }
                    })
                  }
                />
              ))}
            <FilledButton
              variant="outlined"
              label="Close documents"
              disabled={pending}
              onClick={() => setOpen(false)}
            />
          </Stack.Col>
        </Dialog>
      )}
    </>
  );
};

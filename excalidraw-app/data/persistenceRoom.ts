import { PAGE_PRESETS } from "@excalidraw/common";
import { hashElementsVersion } from "@excalidraw/element";

import type {
  FileId,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";

import type { BinaryFileData, BinaryFiles } from "@excalidraw/excalidraw/types";

import {
  putPersistenceFile,
  referencedFiles,
  loadPersistenceFiles,
} from "./persistenceFiles";

import {
  createPersistenceId,
  jsonPut,
  openScene,
  PersistenceError,
  persistenceRequest,
  readRecord,
  sealScene,
} from "./persistenceWire";

import { LEGACY_ROOM_PAGE_SETUP } from ".";

import type { RoomPageSetup, SyncableExcalidrawElement } from ".";
import type { PersistenceScope } from "./persistenceWire";

type RoomScene = {
  readonly elements: readonly OrderedExcalidrawElement[];
  readonly pageSetup: RoomPageSetup;
};

type RoomDraft = RoomScene & { readonly files: BinaryFiles };

const readPageSetup = (value: unknown): RoomPageSetup => {
  if (value == null) {
    return LEGACY_ROOM_PAGE_SETUP;
  }
  const { settings, socketId, updatedAt } = readRecord(value);
  const { pagePreset, pageOrientation, pageModeEnabled } = readRecord(settings);
  if (
    (pagePreset !== null &&
      !Object.keys(PAGE_PRESETS).some((preset) => preset === pagePreset)) ||
    (pageOrientation !== "portrait" && pageOrientation !== "landscape") ||
    typeof pageModeEnabled !== "boolean" ||
    typeof socketId !== "string" ||
    typeof updatedAt !== "number"
  ) {
    throw new PersistenceError(422);
  }
  return {
    settings: {
      pagePreset:
        pagePreset === "A4" || pagePreset === "A5" ? pagePreset : null,
      pageOrientation,
      pageModeEnabled,
    },
    socketId,
    updatedAt,
  };
};

const sceneSignature = ({ elements, pageSetup }: RoomScene) =>
  JSON.stringify([
    elements.map(({ id, version, versionNonce }) => [
      id,
      version,
      versionNonce,
    ]),
    pageSetup.updatedAt,
    pageSetup.socketId,
  ]);

export class RoomPersistence {
  readonly pageActor = createPersistenceId();
  private readonly controller = new AbortController();
  private readonly scope: PersistenceScope;
  private readonly uploads = new Map<
    FileId,
    { readonly file: BinaryFileData; readonly completion: Promise<void> }
  >();
  private publishedFileIds = new Set<string>();
  private revision: number | undefined;
  private savedSignature: string | undefined;
  private operations = Promise.resolve();
  private saving: Promise<void> | undefined;
  private saveRequested = false;

  constructor(id: string, key: string) {
    this.scope = { kind: "rooms", id, key, signal: this.controller.signal };
  }

  close() {
    this.controller.abort();
    this.uploads.clear();
  }

  isSaved(
    elements: readonly SyncableExcalidrawElement[],
    pageSetup: RoomPageSetup | null,
  ) {
    return (
      !!pageSetup &&
      this.savedSignature === sceneSignature({ elements, pageSetup })
    );
  }

  getFiles(ids: readonly FileId[]) {
    return loadPersistenceFiles(this.scope, ids);
  }

  async putFile(file: BinaryFileData) {
    if (this.publishedFileIds.has(file.id)) {
      // FileManager may have local bytes with an existing ID: do not claim
      // success for different content. The adapter confirms it on 409.
      return putPersistenceFile(this.scope, file);
    }
    return this.upload(file);
  }

  private upload(file: BinaryFileData) {
    const pending = this.uploads.get(file.id);
    if (
      pending &&
      pending.file.dataURL === file.dataURL &&
      pending.file.mimeType === file.mimeType
    ) {
      return pending.completion;
    }
    const upload = putPersistenceFile(this.scope, file).catch(
      (error: unknown) => {
        if (this.uploads.get(file.id)?.completion === upload) {
          this.uploads.delete(file.id);
        }
        throw error;
      },
    );
    this.uploads.set(file.id, { file, completion: upload });
    return upload;
  }

  private queue<T>(action: () => Promise<T>): Promise<T> {
    const run = this.operations.then(() => {
      this.controller.signal.throwIfAborted();
      return action();
    });
    this.operations = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  refresh(apply: (scene: RoomScene) => void) {
    return this.queue(() => this.readWinner(apply));
  }

  private async readWinner(apply: (scene: RoomScene) => void) {
    const result = await persistenceRequest(this.scope);
    if (result.status === 404 && (this.revision ?? 0) === 0) {
      this.revision = 0;
      return;
    }
    if (!result.ok) {
      throw new PersistenceError(result.status);
    }
    const envelope = readRecord(await result.json());
    const revision = envelope.revision ?? 0;
    const fileIds = envelope.fileIds ?? [];
    if (
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      !Array.isArray(fileIds) ||
      !fileIds.every((id) => typeof id === "string")
    ) {
      throw new PersistenceError(422);
    }
    const decoded = await openScene(this.scope.key, envelope);
    const payload = Array.isArray(decoded)
      ? { elements: decoded, pageSetup: envelope.pageSetup }
      : readRecord(decoded);
    if (!Array.isArray(payload.elements)) {
      throw new PersistenceError(422);
    }
    const scene: RoomScene = {
      elements: payload.elements,
      pageSetup: readPageSetup(payload.pageSetup),
    };
    this.controller.signal.throwIfAborted();
    this.revision = revision;
    this.publishedFileIds = new Set(fileIds);
    this.savedSignature = sceneSignature(scene);
    apply(scene);
  }

  save(capture: () => RoomDraft | null, apply: (scene: RoomScene) => void) {
    this.saveRequested = true;
    this.saving ??= this.queue(async () => {
      while (this.saveRequested) {
        this.saveRequested = false;
        await this.saveLatest(capture, apply);
      }
    }).finally(() => {
      this.saving = undefined;
    });
    return this.saving;
  }

  private async saveLatest(
    capture: () => RoomDraft | null,
    apply: (scene: RoomScene) => void,
  ) {
    if (this.revision === undefined) {
      await this.readWinner(apply);
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const draft = capture();
      if (!draft || this.savedSignature === sceneSignature(draft)) {
        return;
      }
      const { elements, pageSetup, files } = draft;
      const fileIds = referencedFiles(elements);
      for (const id of fileIds) {
        if (!this.publishedFileIds.has(id)) {
          if (!files[id]) {
            // Relay can announce a pending image before its peer uploads it.
            // Never publish a snapshot with a missing referenced attachment.
            return;
          }
          await this.upload(files[id]);
        }
      }
      const baseRevision = this.revision;
      const result = await persistenceRequest(
        this.scope,
        jsonPut({
          baseRevision,
          sceneVersion: hashElementsVersion(elements) & 0x7fffffff,
          ...(await sealScene(
            this.scope.key,
            JSON.stringify({ elements, pageSetup }),
          )),
          fileIds,
        }),
      );
      if (result.status === 409) {
        await this.readWinner(apply);
        continue;
      }
      if (!result.ok) {
        throw new PersistenceError(result.status);
      }
      const { revision } = readRecord(await result.json());
      if (typeof baseRevision !== "number" || revision !== baseRevision + 1) {
        throw new PersistenceError(422);
      }
      this.revision = revision;
      this.savedSignature = sceneSignature(draft);
      this.publishedFileIds = new Set(fileIds);
      return;
    }
    throw new PersistenceError(409);
  }
}

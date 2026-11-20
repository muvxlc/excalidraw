import { generateEncryptionKey } from "@excalidraw/excalidraw/data/encryption";
import { serializeAsJSON } from "@excalidraw/excalidraw/data/json";

import type { ExcalidrawElement } from "@excalidraw/element/types";

import type { ImportedDataState } from "@excalidraw/excalidraw/data/types";

import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";

import { putPersistenceFile, referencedFiles } from "./persistenceFiles";
import {
  createPersistenceId,
  jsonPut,
  openScene,
  PersistenceError,
  persistenceRequest,
  readRecord,
  sealScene,
} from "./persistenceWire";

import type { PersistenceScope } from "./persistenceWire";

export const publishShare = async (
  elements: readonly ExcalidrawElement[],
  appState: Partial<AppState>,
  files: BinaryFiles,
) => {
  const fileIds = referencedFiles(elements);
  const attachments = fileIds.map((id) => {
    const file = files[id];
    if (!file || file.id !== id) {
      throw new PersistenceError(422);
    }
    return file;
  });
  const scope: PersistenceScope = {
    kind: "shares",
    id: createPersistenceId(),
    key: await generateEncryptionKey(),
  };
  const encrypted = await sealScene(
    scope.key,
    serializeAsJSON(elements, appState, files, "database"),
  );
  const reservation = await persistenceRequest(scope, { method: "POST" });
  if (!reservation.ok) {
    throw new PersistenceError(reservation.status);
  }
  for (const file of attachments) {
    await putPersistenceFile(scope, file);
  }
  const published = await persistenceRequest(
    scope,
    jsonPut({ ...encrypted, fileIds }),
  );
  if (!published.ok) {
    throw new PersistenceError(published.status);
  }
  return { id: scope.id, key: scope.key };
};

export const loadShare = async (
  id: string,
  key: string,
): Promise<ImportedDataState> => {
  const result = await persistenceRequest({ kind: "shares", id, key });
  if (!result.ok) {
    throw new PersistenceError(result.status);
  }
  const { elements, appState } = readRecord(
    await openScene(key, readRecord(await result.json())),
  );
  if (!Array.isArray(elements)) {
    throw new PersistenceError(422);
  }
  // The app restores elements and app state using the same path as imports.
  return { elements, appState: readRecord(appState) };
};

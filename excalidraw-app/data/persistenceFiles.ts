import {
  IMAGE_MIME_TYPES,
  MIME_TYPES,
  toBrandedType,
} from "@excalidraw/common";
import { isInitializedImageElement } from "@excalidraw/element";
import {
  compressData,
  decompressData,
} from "@excalidraw/excalidraw/data/encode";

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";

import type { BinaryFileData, DataURL } from "@excalidraw/excalidraw/types";

import { FILE_UPLOAD_MAX_BYTES } from "../app_constants";

import {
  PersistenceError,
  persistenceRequest,
  readRecord,
} from "./persistenceWire";

import type { PersistenceScope } from "./persistenceWire";

export const referencedFiles = (elements: readonly ExcalidrawElement[]) => [
  ...new Set(
    elements.flatMap((element) =>
      !element.isDeleted && isInitializedImageElement(element)
        ? [element.fileId]
        : [],
    ),
  ),
];

export const decodePersistenceFile = async (
  encrypted: ArrayBuffer,
  scope: PersistenceScope,
  id: FileId,
): Promise<BinaryFileData> => {
  const { data, metadata } = await decompressData(new Uint8Array(encrypted), {
    decryptionKey: scope.key,
  });
  const { id: storedId, mimeType, created, version } = readRecord(metadata);
  const dataURL = new TextDecoder().decode(data);
  if (
    storedId !== id ||
    !dataURL.startsWith("data:") ||
    typeof created !== "number"
  ) {
    throw new PersistenceError(422);
  }
  const supportedMime = Object.values(IMAGE_MIME_TYPES).find(
    (candidate) => candidate === mimeType,
  );
  return {
    id,
    dataURL: toBrandedType<DataURL>(dataURL),
    mimeType: supportedMime ?? MIME_TYPES.binary,
    created,
    lastRetrieved: Date.now(),
    version: typeof version === "number" ? version : undefined,
  };
};

const getFile = async (scope: PersistenceScope, id: FileId) => {
  const response = await persistenceRequest(scope, undefined, id);
  if (!response.ok) {
    throw new PersistenceError(response.status);
  }
  return decodePersistenceFile(await response.arrayBuffer(), scope, id);
};

export const putPersistenceFile = async (
  scope: PersistenceScope,
  file: BinaryFileData,
) => {
  const { id, dataURL, mimeType, created, version } = file;
  const bytes = new TextEncoder().encode(dataURL);
  if (bytes.byteLength > FILE_UPLOAD_MAX_BYTES) {
    throw new PersistenceError(413);
  }
  const body = await compressData(bytes, {
    encryptionKey: scope.key,
    metadata: { id, mimeType, created, version },
  });
  const response = await persistenceRequest(
    scope,
    {
      method: "PUT",
      headers: { "Content-Type": MIME_TYPES.binary },
      body,
    },
    file.id,
  );
  if (response.status === 409 && scope.kind === "rooms") {
    // Another peer or a previous page load may have uploaded independently
    // encrypted bytes. Accept only a file authenticated by our key with
    // identical original data (and the same authenticated file ID).
    const stored = await getFile(scope, file.id);
    if (stored.dataURL === dataURL && stored.mimeType === file.mimeType) {
      return;
    }
  }
  if (!response.ok) {
    throw new PersistenceError(response.status);
  }
};

export const loadPersistenceFiles = async (
  scope: PersistenceScope,
  ids: readonly FileId[],
) => {
  const loadedFiles: BinaryFileData[] = [];
  const erroredFiles = new Map<FileId, true>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      try {
        loadedFiles.push(await getFile(scope, id));
      } catch (error) {
        if (!(error instanceof Error) && typeof error !== "string") {
          throw error;
        }
        erroredFiles.set(id, true);
      }
    }),
  );
  return { loadedFiles, erroredFiles };
};

import { IMAGE_MIME_TYPES, MIME_TYPES } from "@excalidraw/common";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { z } from "zod";

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  DataURL,
} from "@excalidraw/excalidraw/types";

import { getAuthIdToken } from "../auth";

import type { OwnerEditorData } from "./ownerDraftStorage";

const pathId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const revision = z.int().nonnegative();
const timestamp = z.int().nonnegative();
const assetRef = z.strictObject({
  ownerUid: z.string().min(1),
  documentId: pathId,
  assetId: pathId,
});
const summary = z.strictObject({
  id: pathId,
  ownerUid: z.string().min(1),
  title: z.string().max(1024),
  revision,
  updatedAt: timestamp,
  assetRefs: z.array(assetRef),
});
const fileMeta = z.strictObject({
  mimeType: z.literal([...Object.values(IMAGE_MIME_TYPES), MIME_TYPES.binary]),
  created: timestamp,
});
const scene = z.strictObject({
  // The portable scene evolves independently; restoreElements owns migrations.
  elements: z.array(
    z.object({ id: z.string(), type: z.string() }).catchall(z.json()),
  ),
  appState: z.record(z.string(), z.json()).default({}),
  filesMeta: z.record(pathId, fileMeta).default({}),
});
const document = summary.extend({ scene });
const collection = z.strictObject({ documents: z.array(summary) });
const receipt = z.strictObject({ revision, updatedAt: timestamp });
const errorBody = z.strictObject({ code: z.string().min(1) });
const conflictBody = errorBody.extend({ currentRevision: revision });

export type OwnerDocumentSummary = Readonly<
  Omit<z.output<typeof summary>, "assetRefs">
> & {
  readonly assetRefs: readonly Readonly<z.output<typeof assetRef>>[];
};
export type OwnerDocumentScope = {
  readonly ownerUid: string;
  readonly documentId: string;
};
export type OwnerScene = {
  readonly elements: readonly ExcalidrawElement[];
  readonly appState: Partial<AppState>;
};
export type OwnerDocumentPayload = OwnerDocumentSummary & {
  readonly scene: OwnerScene & {
    readonly filesMeta: Readonly<Record<string, z.output<typeof fileMeta>>>;
  };
};
export type OwnerDocumentWrite = Pick<
  OwnerDocumentPayload,
  "title" | "scene" | "assetRefs"
> & {
  readonly baseRevision: number;
};
export type OwnerApiFailure =
  | {
      readonly kind: "conflict";
      readonly currentRevision: number;
      readonly code: string;
    }
  | {
      readonly kind:
        | "too-large"
        | "missing-attachment"
        | "not-found"
        | "unauthorized";
      readonly code: string;
    }
  | { readonly kind: "network-error" }
  | { readonly kind: "error"; readonly status: number; readonly code: string };

const apiError = (status: number, code: string): OwnerApiFailure => ({
  kind: "error",
  status,
  code,
});
const networkError = { kind: "network-error" } as const;
const invalidResponse = (status: number) =>
  apiError(status, "invalid-response");
const root = "/api/documents";
const documentPath = ({ documentId }: OwnerDocumentScope, assetId?: string) =>
  pathId.safeParse(documentId).success
    ? assetId === undefined
      ? `${root}/${documentId}`
      : pathId.safeParse(assetId).success
      ? `${root}/${documentId}/assets/${assetId}`
      : null
    : null;

const readJson = (response: Response): Promise<unknown> =>
  response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  });

const readFailure = async (response: Response): Promise<OwnerApiFailure> => {
  const { status } = response;
  const body = await readJson(response);
  const conflict = status === 409 ? conflictBody.safeParse(body) : null;
  if (conflict?.success) {
    return { kind: "conflict", ...conflict.data };
  }
  const parsed = errorBody.safeParse(body);
  if (!parsed.success) {
    return invalidResponse(status);
  }
  const { code } = parsed.data;
  switch (status) {
    case 401:
      return { kind: "unauthorized", code };
    case 404:
      return { kind: "not-found", code };
    case 413:
      return { kind: "too-large", code };
    case 400:
      return code === "missing-attachment"
        ? { kind: "missing-attachment", code }
        : apiError(status, code);
    default:
      return apiError(status, code);
  }
};

const request = async <T>(
  ownerUid: string,
  target: { readonly path: string | null; readonly init?: RequestInit },
  decode: (response: Response) => T | Promise<T>,
): Promise<T | OwnerApiFailure> => {
  if (!target.path) {
    return apiError(400, "invalid-path-id");
  }
  try {
    const token = await getAuthIdToken(ownerUid);
    if (!token) {
      return { kind: "unauthorized", code: "unauthenticated" };
    }
    const headers = new Headers(target.init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await fetch(target.path, {
      ...target.init,
      headers,
      mode: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    return await (response.ok ? decode(response) : readFailure(response));
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException) {
      return networkError;
    }
    throw error;
  }
};

const decodeJson =
  <T, R>(
    schema: z.ZodType<T>,
    statuses: readonly number[],
    success: (value: T) => R | OwnerApiFailure,
  ) =>
  async (response: Response) => {
    const data = schema.safeParse(await readJson(response));
    return statuses.includes(response.status) && data.success
      ? success(data.data)
      : invalidResponse(response.status);
  };

const belongsTo = (value: OwnerDocumentSummary, ownerUid: string) =>
  value.ownerUid === ownerUid &&
  value.assetRefs.every(
    (ref) => ref.ownerUid === ownerUid && ref.documentId === value.id,
  ) &&
  new Set(value.assetRefs.map((ref) => ref.assetId)).size ===
    value.assetRefs.length;

export const listDocuments = (ownerUid: string) =>
  request(
    ownerUid,
    { path: root },
    decodeJson(collection, [200], ({ documents }) =>
      documents.every((doc) => belongsTo(doc, ownerUid))
        ? { kind: "ok" as const, documents }
        : invalidResponse(200),
    ),
  );

export const getDocument = (scope: OwnerDocumentScope) =>
  request(
    scope.ownerUid,
    { path: documentPath(scope) },
    decodeJson(document, [200], (value) => {
      if (
        value.id !== scope.documentId ||
        !belongsTo(value, scope.ownerUid) ||
        value.assetRefs.some(
          (ref) => !Object.hasOwn(value.scene.filesMeta, ref.assetId),
        )
      ) {
        return invalidResponse(200);
      }
      const { elements, appState, filesMeta } = value.scene;
      // The importer accepts legacy fields and normalizes them to editor types.
      const portable = elements as (typeof elements[number] &
        ExcalidrawElement)[];
      const restored: OwnerDocumentPayload = {
        ...value,
        scene: {
          elements: restoreElements(portable, null, { repairBindings: true }),
          appState,
          filesMeta,
        },
      };
      return { kind: "ok" as const, document: restored };
    }),
  );

export const putDocument = (
  scope: OwnerDocumentScope,
  value: OwnerDocumentWrite,
) =>
  request(
    scope.ownerUid,
    {
      path: documentPath(scope),
      init: {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value),
      },
    },
    decodeJson(receipt, [200, 201], (data) =>
      data.revision === value.baseRevision + 1
        ? { kind: "saved" as const, ...data }
        : invalidResponse(200),
    ),
  );

const emptyResponse =
  <T extends "uploaded" | "deleted">(kind: T) =>
  (response: Response) =>
    response.status === 204 ? { kind } : invalidResponse(response.status);

export const deleteDocument = (scope: OwnerDocumentScope) =>
  request(
    scope.ownerUid,
    { path: documentPath(scope), init: { method: "DELETE" } },
    emptyResponse("deleted"),
  );

export const getDocumentAsset = (scope: OwnerDocumentScope, assetId: string) =>
  request(
    scope.ownerUid,
    { path: documentPath(scope, assetId) },
    async (response) => {
      if (
        response.status !== 200 ||
        response.headers.get("Content-Type") !== MIME_TYPES.binary
      ) {
        return invalidResponse(response.status);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.length
        ? { kind: "ok" as const, bytes }
        : invalidResponse(response.status);
    },
  );

export class InvalidOwnerDataUrlError extends Error {}

export const dataUrlToBytes = (dataURL: DataURL): Uint8Array<ArrayBuffer> => {
  const comma = dataURL.indexOf(",");
  if (!dataURL.startsWith("data:") || comma < 0) {
    throw new InvalidOwnerDataUrlError("Expected a data URL.");
  }
  try {
    const payload = dataURL.slice(comma + 1);
    const data = payload.includes("%") ? decodeURIComponent(payload) : payload;
    if (/;base64$/i.test(dataURL.slice(0, comma))) {
      const decoded = atob(data);
      const bytes = new Uint8Array(decoded.length);
      for (let index = 0; index < decoded.length; index++) {
        bytes[index] = decoded.charCodeAt(index);
      }
      return bytes;
    }
    return new TextEncoder().encode(data);
  } catch (error) {
    if (error instanceof URIError || error instanceof DOMException) {
      throw new InvalidOwnerDataUrlError("Malformed data URL.", {
        cause: error,
      });
    }
    throw error;
  }
};

export const bytesToDataUrl = (
  bytes: Uint8Array,
  mimeType: BinaryFileData["mimeType"],
): DataURL => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return `data:${mimeType};base64,${btoa(binary)}` as DataURL;
};

export const putDocumentAsset = (
  scope: OwnerDocumentScope,
  file: BinaryFileData,
) => {
  try {
    return request(
      scope.ownerUid,
      {
        path: documentPath(scope, file.id),
        init: {
          method: "PUT",
          headers: { "Content-Type": MIME_TYPES.binary },
          body: dataUrlToBytes(file.dataURL),
        },
      },
      emptyResponse("uploaded"),
    );
  } catch (error) {
    if (error instanceof InvalidOwnerDataUrlError) {
      return Promise.resolve(apiError(400, "invalid-file-data"));
    }
    throw error;
  }
};

export const prepareOwnerWrite = (
  doc: OwnerDocumentSummary,
  data: OwnerEditorData,
  ids: readonly FileId[],
) => {
  const files: BinaryFileData[] = [];
  for (const id of ids) {
    const file = Object.hasOwn(data.files, id) ? data.files[id] : undefined;
    if (!file || file.id !== id) {
      return null;
    }
    files.push(file);
  }
  const payload: OwnerDocumentWrite = {
    title: doc.title,
    baseRevision: doc.revision,
    assetRefs: ids.map((assetId) => ({
      assetId,
      ownerUid: doc.ownerUid,
      documentId: doc.id,
    })),
    scene: {
      elements: data.elements,
      appState: data.appState,
      filesMeta: Object.fromEntries(
        files.map(({ id, mimeType, created }) => [id, { mimeType, created }]),
      ),
    },
  };
  return { files, payload };
};

export const ownerApiErrorMessage = (failure: OwnerApiFailure) =>
  failure.kind === "error" && failure.code === "attachment-id-conflict"
    ? "This attachment ID already contains different bytes. Insert the file as a new image and retry."
    : {
        unauthorized: "Sign in again to access your documents.",
        "network-error": "Could not reach the document server. Try again.",
        "too-large":
          "The server rejected the size or storage quota. Remove or replace a file and retry.",
        "missing-attachment":
          "A required attachment is missing. Retry the save.",
        "not-found": "The document or an attachment was not found.",
        conflict: "This document was updated elsewhere.",
        error: "The document request failed. Check the files and try again.",
      }[failure.kind];

export const downloadOwnerFiles = async (doc: OwnerDocumentPayload) => {
  const scope = { ownerUid: doc.ownerUid, documentId: doc.id };
  const results = await Promise.all(
    doc.assetRefs.map(async ({ assetId }) => {
      const asset = await getDocumentAsset(scope, assetId);
      if (asset.kind !== "ok") {
        return asset;
      }
      const meta = doc.scene.filesMeta[assetId];
      return {
        id: assetId as FileId,
        ...meta,
        dataURL: bytesToDataUrl(asset.bytes, meta.mimeType),
      };
    }),
  );
  const files: [string, BinaryFileData][] = [];
  for (const asset of results) {
    if ("kind" in asset) {
      return asset;
    }
    files.push([asset.id, asset]);
  }
  return { kind: "ok" as const, files: Object.fromEntries(files) };
};

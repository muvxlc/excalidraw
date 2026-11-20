import { bytesToHexString } from "@excalidraw/common";
import {
  decryptData,
  encryptData,
  IV_LENGTH_BYTES,
} from "@excalidraw/excalidraw/data/encryption";

// Disjoint from the IDs issued by the old room and share generators. Do not
// route by probing the API: a miss (or wrong key) is not a legacy link.
export const isPersistenceId = (id: string) => /^b2-[0-9a-f]{32}$/.test(id);

export const createPersistenceId = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `b2-${bytesToHexString(bytes)}`;
};

export type PersistenceScope = {
  readonly kind: "rooms" | "shares";
  readonly id: string;
  readonly key: string;
  readonly signal?: AbortSignal;
};

export class PersistenceError extends Error {
  constructor(readonly status: number) {
    super(`Encrypted persistence failed (${status})`);
  }
}

export const persistenceRequest = async (
  scope: PersistenceScope,
  init?: RequestInit,
  fileId?: string,
) => {
  const suffix =
    fileId === undefined ? "" : `/files/${encodeURIComponent(fileId)}`;
  const url = `/api/${scope.kind}/${scope.id}${suffix}`;
  // The request is replayed at most once with the same already-serialized
  // body. A3's receipts and immutable PUTs make a lost response safe.
  for (let attempt = 0; ; attempt++) {
    scope.signal?.throwIfAborted();
    const request = new AbortController();
    const abort = () => request.abort(scope.signal?.reason);
    scope.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => request.abort(), 20_000);
    try {
      const response = await fetch(url, {
        ...init,
        signal: request.signal,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
      if (response.status < 500 || attempt === 1 || !init?.method) {
        return response;
      }
      await response.body?.cancel();
    } catch (error) {
      if (
        attempt === 1 ||
        !init?.method ||
        scope.signal?.aborted ||
        (!(error instanceof TypeError) && !request.signal.aborted)
      ) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      scope.signal?.removeEventListener("abort", abort);
    }
  }
};

export const jsonPut = (body: unknown): RequestInit => ({
  method: "PUT",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const isRecord = (data: unknown): data is Record<string, unknown> =>
  typeof data === "object" && data !== null && !Array.isArray(data);

export const readRecord = (data: unknown) => {
  if (!isRecord(data)) {
    throw new PersistenceError(422);
  }
  return data;
};

const fromBase64 = (encoded: string) =>
  Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));

const toBase64 = (bytes: Uint8Array) => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
};

export const sealScene = async (key: string, body: string) => {
  const { iv, encryptedBuffer } = await encryptData(key, body);
  return {
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(encryptedBuffer)),
  };
};

export const openScene = async (
  key: string,
  envelope: Readonly<Record<string, unknown>>,
): Promise<unknown> => {
  if (
    typeof envelope.iv !== "string" ||
    typeof envelope.ciphertext !== "string"
  ) {
    throw new PersistenceError(422);
  }
  const iv = fromBase64(envelope.iv);
  if (iv.length !== IV_LENGTH_BYTES) {
    throw new PersistenceError(422);
  }
  const decoded = await decryptData(iv, fromBase64(envelope.ciphertext), key);
  return JSON.parse(new TextDecoder().decode(decoded));
};

import { reconcileElements } from "@excalidraw/excalidraw";
import { MIME_TYPES, toBrandedType } from "@excalidraw/common";
import { decompressData } from "@excalidraw/excalidraw/data/encode";
import {
  encryptData,
  decryptData,
} from "@excalidraw/excalidraw/data/encryption";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";
import { getSceneVersion } from "@excalidraw/element";
import { initializeApp } from "firebase/app";
import {
  getFirestore,
  doc,
  getDoc,
  runTransaction,
  Bytes,
} from "firebase/firestore";
import { getStorage, ref, uploadBytes } from "firebase/storage";

import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type {
  AppState,
  BinaryFileData,
  BinaryFileMetadata,
  DataURL,
} from "@excalidraw/excalidraw/types";

import { FILE_CACHE_MAX_AGE_SEC } from "../app_constants";

import {
  compareRoomPageSetup,
  getCollabPageSettings,
  getSyncableElements,
  LEGACY_ROOM_PAGE_SETUP,
} from ".";

import type { RoomPageSetup, SyncableExcalidrawElement } from ".";
import type Portal from "../collab/Portal";
import type { Socket } from "socket.io-client";

// private
// -----------------------------------------------------------------------------

let FIREBASE_CONFIG: Record<string, any>;
try {
  FIREBASE_CONFIG = JSON.parse(import.meta.env.VITE_APP_FIREBASE_CONFIG);
} catch (error: any) {
  console.warn(
    `Error JSON parsing firebase config. Supplied value: ${
      import.meta.env.VITE_APP_FIREBASE_CONFIG
    }`,
  );
  FIREBASE_CONFIG = {};
}

let firebaseApp: ReturnType<typeof initializeApp> | null = null;
let firestore: ReturnType<typeof getFirestore> | null = null;
let firebaseStorage: ReturnType<typeof getStorage> | null = null;

const _initializeFirebase = () => {
  if (!firebaseApp) {
    firebaseApp = initializeApp(FIREBASE_CONFIG);
  }
  return firebaseApp;
};

const _getFirestore = () => {
  if (!firestore) {
    firestore = getFirestore(_initializeFirebase());
  }
  return firestore;
};

const _getStorage = () => {
  if (!firebaseStorage) {
    firebaseStorage = getStorage(_initializeFirebase());
  }
  return firebaseStorage;
};

// -----------------------------------------------------------------------------

export const loadFirebaseStorage = async () => {
  return _getStorage();
};

type FirebaseStoredScene = {
  sceneVersion: number;
  iv: Bytes;
  ciphertext: Bytes;
};

type FirebaseRoomPayload = {
  elements: readonly ExcalidrawElement[];
  pageSetup: RoomPageSetup;
};

const decryptRoom = async (
  data: FirebaseStoredScene,
  roomKey: string,
): Promise<FirebaseRoomPayload> => {
  const ciphertext = data.ciphertext.toUint8Array() as Uint8Array<ArrayBuffer>;
  const iv = data.iv.toUint8Array() as Uint8Array<ArrayBuffer>;
  const decrypted = await decryptData(iv, ciphertext, roomKey);
  const payload: FirebaseRoomPayload | ExcalidrawElement[] = JSON.parse(
    new TextDecoder().decode(decrypted),
  );
  return Array.isArray(payload)
    ? { elements: payload, pageSetup: LEGACY_ROOM_PAGE_SETUP }
    : {
        elements: payload.elements,
        pageSetup: {
          ...payload.pageSetup,
          settings: getCollabPageSettings(payload.pageSetup.settings),
        },
      };
};

const firebaseSceneCache = new WeakMap<
  Socket,
  { sceneVersion: number; pageSetup: RoomPageSetup }
>();

export const isSavedToFirebase = (
  portal: Portal,
  elements: readonly ExcalidrawElement[],
  pageSetup: RoomPageSetup | null,
): boolean => {
  if (!portal.socket || !portal.roomId || !portal.roomKey) {
    return true;
  }
  const cached = firebaseSceneCache.get(portal.socket);
  return (
    !!cached &&
    cached.sceneVersion === getSceneVersion(elements) &&
    !!pageSetup &&
    compareRoomPageSetup(cached.pageSetup, pageSetup) === 0
  );
};

export const saveFilesToFirebase = async ({
  prefix,
  files,
}: {
  prefix: string;
  files: { id: FileId; buffer: Uint8Array }[];
}) => {
  const storage = await loadFirebaseStorage();

  const erroredFiles: FileId[] = [];
  const savedFiles: FileId[] = [];

  await Promise.all(
    files.map(async ({ id, buffer }) => {
      try {
        const storageRef = ref(storage, `${prefix}/${id}`);
        await uploadBytes(storageRef, buffer, {
          cacheControl: `public, max-age=${FILE_CACHE_MAX_AGE_SEC}`,
        });
        savedFiles.push(id);
      } catch (error: any) {
        erroredFiles.push(id);
      }
    }),
  );

  return { savedFiles, erroredFiles };
};

const createFirebaseSceneDocument = async (
  elements: readonly SyncableExcalidrawElement[],
  roomKey: string,
  pageSetup: RoomPageSetup,
) => {
  const payload: FirebaseRoomPayload = { elements, pageSetup };
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const { encryptedBuffer, iv } = await encryptData(roomKey, encoded);
  return {
    sceneVersion: getSceneVersion(elements),
    ciphertext: Bytes.fromUint8Array(new Uint8Array(encryptedBuffer)),
    iv: Bytes.fromUint8Array(iv),
  };
};

export const saveToFirebase = async (
  portal: Portal,
  elements: readonly SyncableExcalidrawElement[],
  appState: AppState,
  pageSetup: RoomPageSetup,
) => {
  const { roomId, roomKey, socket } = portal;
  if (
    !roomId ||
    !roomKey ||
    !socket ||
    isSavedToFirebase(portal, elements, pageSetup)
  ) {
    return null;
  }

  const firestore = _getFirestore();
  const docRef = doc(firestore, "scenes", roomId);
  const stored = await runTransaction(firestore, async (transaction) => {
    const snapshot = await transaction.get(docRef);
    if (!snapshot.exists()) {
      transaction.set(
        docRef,
        await createFirebaseSceneDocument(elements, roomKey, pageSetup),
      );
      return { elements, pageSetup };
    }

    const previous = await decryptRoom(
      snapshot.data() as FirebaseStoredScene,
      roomKey,
    );
    const reconciled = getSyncableElements(
      reconcileElements(
        elements,
        toBrandedType<readonly RemoteExcalidrawElement[]>(
          restoreElements(previous.elements, null),
        ),
        appState,
      ),
    );
    // Use the edit revision even on retries. Saving an old snapshot must not make it newer.
    const winner =
      compareRoomPageSetup(pageSetup, previous.pageSetup) > 0
        ? pageSetup
        : previous.pageSetup;
    transaction.update(
      docRef,
      await createFirebaseSceneDocument(reconciled, roomKey, winner),
    );
    return { elements: reconciled, pageSetup: winner };
  });

  firebaseSceneCache.set(socket, {
    sceneVersion: getSceneVersion(stored.elements),
    pageSetup: stored.pageSetup,
  });
  return {
    ...stored,
    elements: toBrandedType<readonly RemoteExcalidrawElement[]>(
      stored.elements,
    ),
  };
};

export const loadFromFirebase = async (
  roomId: string,
  roomKey: string,
  socket: Socket | null,
) => {
  const docSnap = await getDoc(doc(_getFirestore(), "scenes", roomId));
  if (!docSnap.exists()) {
    return null;
  }
  const room = await decryptRoom(
    docSnap.data() as FirebaseStoredScene,
    roomKey,
  );
  const elements = getSyncableElements(
    restoreElements(room.elements, null, { deleteInvisibleElements: true }),
  );
  if (socket) {
    firebaseSceneCache.set(socket, {
      sceneVersion: getSceneVersion(elements),
      pageSetup: room.pageSetup,
    });
  }
  return { ...room, elements };
};

export const loadFilesFromFirebase = async (
  prefix: string,
  decryptionKey: string,
  filesIds: readonly FileId[],
) => {
  const loadedFiles: BinaryFileData[] = [];
  const erroredFiles = new Map<FileId, true>();

  await Promise.all(
    [...new Set(filesIds)].map(async (id) => {
      try {
        const url = `https://firebasestorage.googleapis.com/v0/b/${
          FIREBASE_CONFIG.storageBucket
        }/o/${encodeURIComponent(prefix.replace(/^\//, ""))}%2F${id}`;
        const response = await fetch(`${url}?alt=media`);
        if (response.status < 400) {
          const arrayBuffer = await response.arrayBuffer();

          const { data, metadata } = await decompressData<BinaryFileMetadata>(
            new Uint8Array(arrayBuffer),
            {
              decryptionKey,
            },
          );

          const dataURL = new TextDecoder().decode(data) as DataURL;

          loadedFiles.push({
            mimeType: metadata.mimeType || MIME_TYPES.binary,
            id,
            dataURL,
            created: metadata?.created || Date.now(),
            lastRetrieved: metadata?.created || Date.now(),
          });
        } else {
          erroredFiles.set(id, true);
        }
      } catch (error: any) {
        erroredFiles.set(id, true);
        console.error(error);
      }
    }),
  );

  return { loadedFiles, erroredFiles };
};

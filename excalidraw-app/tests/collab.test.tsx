import { webcrypto } from "node:crypto";

import { CaptureUpdateAction, newElementWith } from "@excalidraw/excalidraw";
import {
  createRedoAction,
  createUndoAction,
} from "@excalidraw/excalidraw/actions/actionHistory";
import { syncInvalidIndices } from "@excalidraw/element";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { act, render, waitFor } from "@excalidraw/excalidraw/tests/test-utils";
import { vi } from "vitest";

import { StoreIncrement } from "@excalidraw/element";

import { getDefaultAppState } from "@excalidraw/excalidraw/appState";
import {
  encryptData,
  decryptData,
} from "@excalidraw/excalidraw/data/encryption";
import { getSceneVersion } from "@excalidraw/element";
import { Bytes } from "firebase/firestore";

import type { DurableIncrement, EphemeralIncrement } from "@excalidraw/element";
import type { AppState } from "@excalidraw/excalidraw/types";

import { getSyncableElements } from "../data";

import ExcalidrawApp from "../App";

import type { Socket } from "socket.io-client";
import type { CollabPageSettings } from "../data";

const { h } = window;

const firestoreFixture = vi.hoisted(() => ({
  document: undefined as unknown,
  writes: 0,
}));

vi.mock("firebase/app", () => ({ initializeApp: () => ({}) }));
vi.mock("firebase/firestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/firestore")>();
  const read = async () => ({
    exists: () => !!firestoreFixture.document,
    data: () => firestoreFixture.document,
  });
  const write = (_ref: unknown, document: unknown) => {
    firestoreFixture.document = document;
    firestoreFixture.writes++;
  };
  const tx = { get: read, set: write, update: write };
  return {
    ...actual,
    getFirestore: () => ({}),
    doc: () => ({}),
    getDoc: read,
    runTransaction: (
      _db: unknown,
      callback: (transaction: typeof tx) => unknown,
    ) => callback(tx),
  };
});

describe("collaboration page setup", () => {
  const room = { roomId: "test-room", roomKey: "AAAAAAAAAAAAAAAAAAAAAA" };
  const defaults = {
    pagePreset: null,
    pageOrientation: "portrait",
    pageModeEnabled: false,
  } as const;
  const a5 = {
    pagePreset: "A5",
    pageOrientation: "portrait",
    pageModeEnabled: true,
  } as const;
  const elements = syncInvalidIndices([
    API.createElement({
      type: "rectangle",
      id: "room-element",
      width: 100,
      height: 100,
    }),
  ]);
  const syncedElements = getSyncableElements(elements);
  const revision = (
    settings: CollabPageSettings,
    updatedAt: number,
    socketId: string,
  ) => ({ settings, updatedAt, socketId });

  beforeEach(() => {
    vi.stubGlobal("crypto", webcrypto);
    firestoreFixture.document = undefined;
    firestoreFixture.writes = 0;
  });
  afterEach(() => vi.unstubAllGlobals());

  const openClient = async (id: string) => {
    const { default: Collab } = await import("../collab/Collab");
    const client = new Collab({} as ConstructorParameters<typeof Collab>[0]);
    let state: AppState = {
      ...getDefaultAppState(),
      ...defaults,
      width: 0,
      height: 0,
      offsetTop: 0,
      offsetLeft: 0,
    };
    const socketEvents = new Map<string, (...args: never[]) => unknown>();
    const send = vi.fn();
    const socket = {
      id,
      on: (event: string, handler: (...args: never[]) => unknown) =>
        socketEvents.set(event, handler),
      emit: send,
    } as unknown as Socket;
    client.excalidrawAPI = {
      getAppState: () => state,
      getSceneElementsIncludingDeleted: () => elements,
      updateScene: ({
        appState,
      }: Parameters<typeof client.excalidrawAPI.updateScene>[0]) => {
        state = { ...state, ...appState };
      },
    } as unknown as typeof client.excalidrawAPI;
    client.portal.open(socket, room.roomId, room.roomKey);
    client.portal.socketInitialized = true;
    client.portal.queueFileUpload = Object.assign(async () => {}, {
      cancel: () => {},
      flush: async () => {},
    });
    client.setLastBroadcastedOrReceivedSceneVersion(getSceneVersion(elements));
    elements.forEach((element) =>
      client.portal.broadcastedElementVersions.set(element.id, element.version),
    );
    client.applyRemotePageSettings(revision(defaults, 1, "creator"));
    return {
      client,
      socket,
      send,
      socketEvents,
      state: () => state,
      edit: (settings: CollabPageSettings) => {
        state = { ...state, ...settings };
        client.broadcastElements(elements);
      },
      receive: async (index: number, from: typeof send) => {
        const [, , encrypted, iv] = from.mock.calls[index];
        const data = JSON.parse(
          new TextDecoder().decode(
            await decryptData(iv, encrypted, room.roomKey),
          ),
        );
        client.applyRemotePageSettings(data.payload.pageSetup);
        return data.payload;
      },
    };
  };

  it("broadcasts and saves an A5 edit with identical elements", async () => {
    const { saveToFirebase, loadFromFirebase } = await vi.importActual<
      typeof import("../data/firebase")
    >("../data/firebase");
    const a = await openClient("socket-a");
    const b = await openClient("socket-b");
    await saveToFirebase(
      b.client.portal,
      syncedElements,
      b.state(),
      revision(defaults, 1, "creator"),
    );
    b.edit(a5);
    await waitFor(() => expect(b.send).toHaveBeenCalledTimes(1));
    expect(await a.receive(0, b.send)).toEqual({
      elements: [],
      pageSetup: {
        settings: a5,
        updatedAt: expect.any(Number),
        socketId: "socket-b",
      },
    });
    expect(a.state()).toMatchObject(a5);
    a.client.broadcastElements(elements);
    expect(a.send).not.toHaveBeenCalled();
    const pageSetup = b.client.getRoomPageSetup();
    if (!pageSetup) {
      throw new Error("Expected a local page revision");
    }
    await saveToFirebase(b.client.portal, syncedElements, b.state(), pageSetup);
    expect(firestoreFixture.writes).toBe(2);
    const loaded = await loadFromFirebase(room.roomId, room.roomKey, null);
    expect(loaded?.pageSetup).toEqual(pageSetup);
    expect(
      loaded?.elements.map(({ id, version }) => ({ id, version })),
    ).toEqual(elements.map(({ id, version }) => ({ id, version })));
  });

  it("converges concurrent orientations using socket ID at the same timestamp", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      const a = await openClient("socket-a");
      const b = await openClient("socket-b");
      const landscape = { ...a5, pageOrientation: "landscape" } as const;
      a.edit(a5);
      b.edit(landscape);
      await waitFor(() => {
        expect(a.send).toHaveBeenCalledTimes(1);
        expect(b.send).toHaveBeenCalledTimes(1);
      });
      await b.receive(0, a.send);
      await a.receive(0, b.send);
      expect(a.state()).toMatchObject(landscape);
      expect(b.state()).toMatchObject(landscape);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps newer settings against a stale reconnect snapshot and save", async () => {
    const { saveToFirebase, loadFromFirebase } = await vi.importActual<
      typeof import("../data/firebase")
    >("../data/firebase");
    const stale = await openClient("socket-z");
    const current = await openClient("socket-a");
    const newer = revision(a5, 50, "socket-a");
    current.client.applyRemotePageSettings(newer);
    await saveToFirebase(
      current.client.portal,
      syncedElements,
      current.state(),
      newer,
    );
    stale.socketEvents.get("new-user")?.();
    await waitFor(() => expect(stale.send).toHaveBeenCalledTimes(1));
    await current.receive(0, stale.send);
    expect(current.state()).toMatchObject(a5);
    const staleSetup = stale.client.getRoomPageSetup();
    if (!staleSetup) {
      throw new Error("Expected a stale snapshot");
    }
    await saveToFirebase(
      stale.client.portal,
      syncedElements,
      stale.state(),
      staleSetup,
    );
    expect(
      (await loadFromFirebase(room.roomId, room.roomKey, null))?.pageSetup,
    ).toEqual(newer);
  });

  it("restores legacy encrypted element arrays with default page settings", async () => {
    const { loadFromFirebase } = await vi.importActual<
      typeof import("../data/firebase")
    >("../data/firebase");
    const { encryptedBuffer, iv } = await encryptData(
      room.roomKey,
      new TextEncoder().encode(JSON.stringify(elements)),
    );
    firestoreFixture.document = {
      sceneVersion: getSceneVersion(elements),
      ciphertext: Bytes.fromUint8Array(new Uint8Array(encryptedBuffer)),
      iv: Bytes.fromUint8Array(iv),
    };
    const loaded = await loadFromFirebase(room.roomId, room.roomKey, null);
    expect(loaded?.pageSetup.settings).toEqual(defaults);
    expect(loaded?.elements[0]).toMatchObject({ id: "room-element" });
  });
});

Object.defineProperty(window, "crypto", {
  value: {
    getRandomValues: (arr: number[]) =>
      arr.forEach((v, i) => (arr[i] = Math.floor(Math.random() * 256))),
    subtle: {
      generateKey: () => {},
      exportKey: () => ({ k: "sTdLvMC_M3V8_vGa3UVRDg" }),
    },
  },
});

vi.mock("../../excalidraw-app/data/firebase.ts", () => {
  const loadFromFirebase = async () => null;
  const saveToFirebase = () => {};
  const isSavedToFirebase = () => true;
  const loadFilesFromFirebase = async () => ({
    loadedFiles: [],
    erroredFiles: [],
  });
  const saveFilesToFirebase = async () => ({
    savedFiles: new Map(),
    erroredFiles: new Map(),
  });

  return {
    loadFromFirebase,
    saveToFirebase,
    isSavedToFirebase,
    loadFilesFromFirebase,
    saveFilesToFirebase,
  };
});

vi.mock("socket.io-client", () => {
  return {
    default: () => {
      return {
        close: () => {},
        on: () => {},
        once: () => {},
        off: () => {},
        emit: () => {},
      };
    },
  };
});

/**
 * These test would deserve to be extended by testing collab with (at least) two clients simultanouesly,
 * while having access to both scenes, appstates stores, histories and etc.
 * i.e. multiplayer history tests could be a good first candidate, as we could test both history stacks simultaneously.
 */
describe("collaboration", () => {
  it("should emit two ephemeral increments even though updates get batched", async () => {
    const durableIncrements: DurableIncrement[] = [];
    const ephemeralIncrements: EphemeralIncrement[] = [];

    await render(<ExcalidrawApp />);

    h.store.onStoreIncrementEmitter.on((increment) => {
      if (StoreIncrement.isDurable(increment)) {
        durableIncrements.push(increment);
      } else {
        ephemeralIncrements.push(increment);
      }
    });

    // eslint-disable-next-line dot-notation
    expect(h.store["scheduledMicroActions"].length).toBe(0);
    expect(durableIncrements.length).toBe(0);
    expect(ephemeralIncrements.length).toBe(0);

    const rectProps = {
      type: "rectangle",
      id: "A",
      height: 200,
      width: 100,
      x: 0,
      y: 0,
    } as const;

    const rect = API.createElement({ ...rectProps });

    API.updateScene({
      elements: [rect],
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });

    await waitFor(() => {
      // expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(durableIncrements.length).toBe(1);
    });

    // simulate two batched remote updates
    act(() => {
      h.app.updateScene({
        elements: [newElementWith(h.elements[0], { x: 100 })],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      h.app.updateScene({
        elements: [newElementWith(h.elements[0], { x: 200 })],
        captureUpdate: CaptureUpdateAction.NEVER,
      });

      // we scheduled two micro actions,
      // which confirms they are going to be executed as part of one batched component update
      // eslint-disable-next-line dot-notation
      expect(h.store["scheduledMicroActions"].length).toBe(2);
    });

    await waitFor(() => {
      // altough the updates get batched,
      // we expect two ephemeral increments for each update,
      // and each such update should have the expected change
      expect(ephemeralIncrements.length).toBe(2);
      expect(ephemeralIncrements[0].change.elements.A).toEqual(
        expect.objectContaining({ x: 100 }),
      );
      expect(ephemeralIncrements[1].change.elements.A).toEqual(
        expect.objectContaining({ x: 200 }),
      );
      // eslint-disable-next-line dot-notation
      expect(h.store["scheduledMicroActions"].length).toBe(0);
    });
  });

  it("should allow to undo / redo even on force-deleted elements", async () => {
    await render(<ExcalidrawApp />);
    const rect1Props = {
      type: "rectangle",
      id: "A",
      height: 200,
      width: 100,
    } as const;

    const rect2Props = {
      type: "rectangle",
      id: "B",
      width: 100,
      height: 200,
    } as const;

    const rect1 = API.createElement({ ...rect1Props });
    const rect2 = API.createElement({ ...rect2Props });

    API.updateScene({
      elements: syncInvalidIndices([rect1, rect2]),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });

    API.updateScene({
      elements: syncInvalidIndices([
        rect1,
        newElementWith(h.elements[1], { isDeleted: true }),
      ]),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });

    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
    });

    // one form of force deletion happens when starting the collab, not to sync potentially sensitive data into the server
    window.collab.startCollaboration(null);

    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      // we never delete from the local snapshot as it is used for correct diff calculation
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([expect.objectContaining(rect1Props)]);
    });

    const undoAction = createUndoAction(h.history);
    act(() => h.app.actionManager.executeAction(undoAction));

    // with explicit undo (as addition) we expect our item to be restored from the snapshot!
    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(1);
      expect(API.getRedoStack().length).toBe(1);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false }),
      ]);
    });

    // simulate force deleting the element remotely
    API.updateScene({
      elements: syncInvalidIndices([rect1]),
      captureUpdate: CaptureUpdateAction.NEVER,
    });

    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(1);
      expect(API.getRedoStack().length).toBe(1);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([expect.objectContaining(rect1Props)]);
    });

    const redoAction = createRedoAction(h.history);
    act(() => h.app.actionManager.executeAction(redoAction));

    // with explicit redo (as removal) we again restore the element from the snapshot!
    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      expect(API.getRedoStack().length).toBe(0);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
    });
  });
});

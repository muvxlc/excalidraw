import {
  CaptureUpdateAction,
  getSceneVersion,
  restoreElements,
  zoomToFitBounds,
  reconcileElements,
} from "@excalidraw/excalidraw";
import { ErrorDialog } from "@excalidraw/excalidraw/components/ErrorDialog";
import { APP_NAME, cloneJSON, EVENT, toBrandedType } from "@excalidraw/common";
import {
  IDLE_THRESHOLD,
  ACTIVE_THRESHOLD,
  UserIdleState,
  assertNever,
  isDevEnv,
  isTestEnv,
  preventUnload,
  resolvablePromise,
  throttleRAF,
} from "@excalidraw/common";
import { decryptData } from "@excalidraw/excalidraw/data/encryption";
import { getVisibleSceneBounds } from "@excalidraw/element";
import { newElementWith } from "@excalidraw/element";
import { isImageElement, isInitializedImageElement } from "@excalidraw/element";
import { AbortError } from "@excalidraw/excalidraw/errors";
import { t } from "@excalidraw/excalidraw/i18n";
import { withBatchedUpdates } from "@excalidraw/excalidraw/reactUtils";

import throttle from "lodash.throttle";
import { PureComponent } from "react";

import { bumpElementVersions } from "@excalidraw/excalidraw/data/restore";

import type {
  ReconciledExcalidrawElement,
  RemoteExcalidrawElement,
} from "@excalidraw/excalidraw/data/reconcile";
import type { ImportedDataState } from "@excalidraw/excalidraw/data/types";
import type {
  ExcalidrawElement,
  FileId,
  InitializedExcalidrawImageElement,
  OrderedExcalidrawElement,
} from "@excalidraw/element/types";
import type {
  BinaryFileData,
  ExcalidrawImperativeAPI,
  SocketId,
  Collaborator,
  Gesture,
  UserToFollow,
} from "@excalidraw/excalidraw/types";
import type { Mutable, ValueOf } from "@excalidraw/common/utility-types";

import { appJotaiStore, atom } from "../app-jotai";
import {
  CURSOR_SYNC_TIMEOUT,
  FILE_UPLOAD_MAX_BYTES,
  FIREBASE_STORAGE_PREFIXES,
  INITIAL_SCENE_UPDATE_TIMEOUT,
  LOAD_IMAGES_TIMEOUT,
  WS_SUBTYPES,
  SYNC_FULL_SCENE_INTERVAL_MS,
  WS_EVENTS,
} from "../app_constants";
import {
  compareRoomPageSetup,
  generateCollaborationLinkData,
  getCollaborationLink,
  getCollabPageSettings,
  LEGACY_ROOM_PAGE_SETUP,
  samePageSettings,
  getSyncableElements,
} from "../data";
import {
  encodeFilesForUpload,
  FileManager,
  updateStaleImageStatuses,
} from "../data/FileManager";
import { FileStatusStore } from "../data/fileStatusStore";
import { LocalData } from "../data/LocalData";
import {
  isSavedToFirebase,
  loadFilesFromFirebase,
  loadFromFirebase,
  saveFilesToFirebase,
  saveToFirebase,
} from "../data/firebase";
import {
  importUsernameFromLocalStorage,
  saveUsernameToLocalStorage,
} from "../data/localStorage";
import { resetBrowserStateVersions } from "../data/tabSync";
import { RoomPersistence } from "../data/persistenceRoom";
import { isPersistenceId, PersistenceError } from "../data/persistenceWire";

import { collabErrorIndicatorAtom } from "./CollabError";
import Portal from "./Portal";

import type {
  RoomPageSetup,
  SocketUpdateDataSource,
  SyncableExcalidrawElement,
} from "../data";

export const collabAPIAtom = atom<CollabAPI | null>(null);
export const isCollaboratingAtom = atom(false);
export const isOfflineAtom = atom(false);

interface CollabState {
  errorMessage: string | null;
  /** errors related to saving */
  dialogNotifiedErrors: Record<string, boolean>;
  username: string;
  activeRoomLink: string | null;
}

export const activeRoomLinkAtom = atom<string | null>(null);
export const userToFollowAtom = atom<UserToFollow | null>(null);

type CollabInstance = InstanceType<typeof Collab>;

export interface CollabAPI {
  /** function so that we can access the latest value from stale callbacks */
  isCollaborating: () => boolean;
  onPointerUpdate: CollabInstance["onPointerUpdate"];
  startCollaboration: CollabInstance["startCollaboration"];
  stopCollaboration: CollabInstance["stopCollaboration"];
  syncElements: CollabInstance["syncElements"];
  fetchImageFilesFromFirebase: CollabInstance["fetchImageFilesFromFirebase"];
  setUsername: CollabInstance["setUsername"];
  getUsername: CollabInstance["getUsername"];
  getActiveRoomLink: CollabInstance["getActiveRoomLink"];
  setCollabError: CollabInstance["setErrorDialog"];
  setUserToFollow: CollabInstance["setUserToFollow"];
}

interface CollabProps {
  excalidrawAPI: ExcalidrawImperativeAPI;
}

class Collab extends PureComponent<CollabProps, CollabState> {
  portal: Portal;
  fileManager: FileManager;
  excalidrawAPI: CollabProps["excalidrawAPI"];
  activeIntervalId: number | null;
  idleTimeoutId: number | null;

  private socketInitializationTimer?: number;
  private lastBroadcastedOrReceivedSceneVersion: number = -1;
  private collaborators = new Map<SocketId, Collaborator>();
  /** the socket ids of the users following the current user */
  private followedBy = new Set<SocketId>();
  private roomPersistence: RoomPersistence | undefined;
  private stoppingRoom: RoomPersistence | undefined;
  private resolveRoomInitialization: (() => void) | undefined;
  private roomStart: symbol | undefined;

  constructor(props: CollabProps) {
    super(props);
    this.state = {
      errorMessage: null,
      dialogNotifiedErrors: {},
      username: importUsernameFromLocalStorage() || "",
      activeRoomLink: null,
    };
    this.portal = new Portal(this);
    this.fileManager = this.createRoomFileManager();
    this.excalidrawAPI = props.excalidrawAPI;
    this.activeIntervalId = null;
    this.idleTimeoutId = null;
  }

  private createRoomFileManager = () => {
    const manager: FileManager = new FileManager({
      onFileStatusChange: (updates) => {
        if (manager === this.fileManager) {
          FileStatusStore.updateStatuses(updates);
        }
      },
      getFiles: async (fileIds) => {
        const { roomId, roomKey } = this.portal;
        if (!roomId || !roomKey) {
          throw new AbortError();
        }

        return this.roomPersistence
          ? this.roomPersistence.getFiles(fileIds)
          : loadFilesFromFirebase(`files/rooms/${roomId}`, roomKey, fileIds);
      },
      saveFiles: async ({ addedFiles }) => {
        const persistence = this.roomPersistence;
        if (persistence) {
          await Promise.all(
            [...addedFiles.values()].map((file) => persistence.putFile(file)),
          );
          return { savedFiles: addedFiles, erroredFiles: new Map() };
        }
        const { roomId, roomKey } = this.portal;
        if (!roomId || !roomKey) {
          throw new AbortError();
        }

        const { savedFiles, erroredFiles } = await saveFilesToFirebase({
          prefix: `${FIREBASE_STORAGE_PREFIXES.collabFiles}/${roomId}`,
          files: await encodeFilesForUpload({
            files: addedFiles,
            encryptionKey: roomKey,
            maxBytes: FILE_UPLOAD_MAX_BYTES,
          }),
        });

        return {
          savedFiles: savedFiles.reduce(
            (acc: Map<FileId, BinaryFileData>, id) => {
              const fileData = addedFiles.get(id);
              if (fileData) {
                acc.set(id, fileData);
              }
              return acc;
            },
            new Map(),
          ),
          erroredFiles: erroredFiles.reduce(
            (acc: Map<FileId, BinaryFileData>, id) => {
              const fileData = addedFiles.get(id);
              if (fileData) {
                acc.set(id, fileData);
              }
              return acc;
            },
            new Map(),
          ),
        };
      },
    });
    return manager;
  };

  private onUmmount: (() => void) | null = null;

  componentDidMount() {
    window.addEventListener(EVENT.BEFORE_UNLOAD, this.beforeUnload);
    window.addEventListener("online", this.onOfflineStatusToggle);
    window.addEventListener("offline", this.onOfflineStatusToggle);
    window.addEventListener(EVENT.UNLOAD, this.onUnload);

    const unsubOnUserFollow = this.excalidrawAPI.onUserFollow((payload) => {
      this.setUserToFollow(
        payload.action === "FOLLOW" ? payload.userToFollow : null,
      );
    });
    const throttledRelayUserViewportBounds = throttleRAF(
      this.relayVisibleSceneBounds,
    );
    const unsubOnScrollChange = this.excalidrawAPI.onScrollChange(() =>
      throttledRelayUserViewportBounds(),
    );
    this.onUmmount = () => {
      unsubOnUserFollow();
      unsubOnScrollChange();
    };

    this.onOfflineStatusToggle();

    const collabAPI: CollabAPI = {
      isCollaborating: this.isCollaborating,
      onPointerUpdate: this.onPointerUpdate,
      startCollaboration: this.startCollaboration,
      syncElements: this.syncElements,
      fetchImageFilesFromFirebase: this.fetchImageFilesFromFirebase,
      stopCollaboration: this.stopCollaboration,
      setUsername: this.setUsername,
      getUsername: this.getUsername,
      getActiveRoomLink: this.getActiveRoomLink,
      setCollabError: this.setErrorDialog,
      setUserToFollow: this.setUserToFollow,
    };

    appJotaiStore.set(collabAPIAtom, collabAPI);

    if (isTestEnv() || isDevEnv()) {
      window.collab = window.collab || ({} as Window["collab"]);
      Object.defineProperties(window, {
        collab: {
          configurable: true,
          value: this,
        },
      });
    }
  }

  onOfflineStatusToggle = () => {
    appJotaiStore.set(isOfflineAtom, !window.navigator.onLine);
  };

  componentWillUnmount() {
    this.destroySocketClient({ isUnload: true });
    window.removeEventListener("online", this.onOfflineStatusToggle);
    window.removeEventListener("offline", this.onOfflineStatusToggle);
    window.removeEventListener(EVENT.BEFORE_UNLOAD, this.beforeUnload);
    window.removeEventListener(EVENT.UNLOAD, this.onUnload);
    window.removeEventListener(EVENT.POINTER_MOVE, this.onPointerMove);
    window.removeEventListener(
      EVENT.VISIBILITY_CHANGE,
      this.onVisibilityChange,
    );
    if (this.activeIntervalId) {
      window.clearInterval(this.activeIntervalId);
      this.activeIntervalId = null;
    }
    if (this.idleTimeoutId) {
      window.clearTimeout(this.idleTimeoutId);
      this.idleTimeoutId = null;
    }
    this.onUmmount?.();
  }

  isCollaborating = () => appJotaiStore.get(isCollaboratingAtom)!;

  private setIsCollaborating = (isCollaborating: boolean) => {
    appJotaiStore.set(isCollaboratingAtom, isCollaborating);
  };

  private onUnload = () => {
    this.destroySocketClient({ isUnload: true });
  };

  private beforeUnload = withBatchedUpdates((event: BeforeUnloadEvent) => {
    const syncableElements = getSyncableElements(
      this.getSceneElementsIncludingDeleted(),
    );

    if (
      this.isCollaborating() &&
      this.hasRoomScene &&
      (this.fileManager.shouldPreventUnload(syncableElements) ||
        !(this.roomPersistence
          ? this.roomPersistence.isSaved(
              syncableElements,
              this.getRoomPageSetup(),
            )
          : isSavedToFirebase(
              this.portal,
              syncableElements,
              this.getRoomPageSetup(),
            )))
    ) {
      // this won't run in time if user decides to leave the site, but
      //  the purpose is to run in immediately after user decides to stay
      this.saveCollabRoomToFirebase(syncableElements);

      if (import.meta.env.VITE_APP_DISABLE_PREVENT_UNLOAD !== "true") {
        preventUnload(event);
      } else {
        console.warn(
          "preventing unload disabled (VITE_APP_DISABLE_PREVENT_UNLOAD)",
        );
      }
    }
  });

  saveCollabRoomToFirebase = async (
    syncableElements: readonly SyncableExcalidrawElement[],
    onCurrentSnapshotSaved?: () => void,
  ) => {
    const socket = this.portal.socket;
    const pageSetup = this.getRoomPageSetup();
    const persistence = this.roomPersistence;
    try {
      if (!this.hasRoomScene || !socket || !pageSetup) {
        if (onCurrentSnapshotSaved) {
          throw new PersistenceError(409);
        }
        return;
      }
      if (persistence) {
        const capture = () => {
          const currentPageSetup = this.roomPageSetup;
          return this.hasRoomScene &&
            this.portal.socket === socket &&
            currentPageSetup
            ? {
                elements: cloneJSON(
                  getSyncableElements(this.getSceneElementsIncludingDeleted()),
                ),
                pageSetup: currentPageSetup,
                files: this.excalidrawAPI.getFiles(),
              }
            : null;
        };
        // An earlier in-flight save or a no-op for a missing attachment
        // isn't proof that the current canvas can be recovered.
        const attempts = onCurrentSnapshotSaved ? 3 : 1;
        for (let attempt = 0; attempt < attempts; attempt++) {
          await persistence.save(capture, this.applyPersistenceWinner);
          if (
            this.roomPersistence !== persistence ||
            this.portal.socket !== socket
          ) {
            return;
          }
          if (onCurrentSnapshotSaved) {
            this.recordLocalPageSetup();
            if (
              !persistence.isSaved(
                getSyncableElements(this.getSceneElementsIncludingDeleted()),
                this.getRoomPageSetup(),
              )
            ) {
              continue;
            }
          }
          this.resetErrorIndicator();
          onCurrentSnapshotSaved?.();
          return;
        }
        throw new PersistenceError(409);
      }
      const storedElements = await saveToFirebase(
        this.portal,
        cloneJSON(syncableElements),
        this.excalidrawAPI.getAppState(),
        pageSetup,
      );

      if (this.portal.socket !== socket) {
        return;
      }
      this.resetErrorIndicator();

      if (this.isCollaborating() && storedElements) {
        this.applyRemotePageSettings(storedElements.pageSetup);
        this.handleRemoteSceneUpdate(
          this._reconcileElements(storedElements.elements),
        );
      }
    } catch (error) {
      if (
        this.portal.socket !== socket ||
        this.roomPersistence !== persistence
      ) {
        return;
      }
      const tooBig =
        error instanceof PersistenceError
          ? error.status === 413
          : error instanceof Error &&
            /is longer than.*?bytes/.test(error.message);
      const errorMessage = tooBig
        ? t("errors.collabSaveFailed_sizeExceeded")
        : t("errors.collabSaveFailed");

      if (
        !this.state.dialogNotifiedErrors[errorMessage] ||
        !this.isCollaborating()
      ) {
        this.setErrorDialog(errorMessage);
        this.setState({
          dialogNotifiedErrors: {
            ...this.state.dialogNotifiedErrors,
            [errorMessage]: true,
          },
        });
      }

      if (this.isCollaborating()) {
        this.setErrorIndicator(errorMessage);
      }

      if (!persistence) {
        console.error(error);
      }
    }
  };

  stopCollaboration = (keepRemoteState = true, onStopped?: () => void) => {
    const persistence = this.roomPersistence;
    if (persistence && keepRemoteState) {
      if (
        this.stoppingRoom !== persistence &&
        window.confirm(t("alerts.collabStopOverridePrompt"))
      ) {
        void this.stopB2Collaboration(persistence, onStopped);
      }
      return;
    }

    this.queueBroadcastAllElements.cancel();
    this.queueSaveToFirebase.cancel();
    this.queueSaveToPersistence.cancel();
    this.loadImageFiles.cancel();
    this.resetErrorIndicator(true);

    if (!this.roomPersistence) {
      this.saveCollabRoomToFirebase(
        getSyncableElements(
          this.excalidrawAPI.getSceneElementsIncludingDeleted(),
        ),
      );
    }

    if (this.portal.socket && this.fallbackInitializationHandler) {
      this.portal.socket.off(
        "connect_error",
        this.fallbackInitializationHandler,
      );
    }

    if (!keepRemoteState) {
      LocalData.fileStorage.reset();
      this.destroySocketClient();
    } else if (window.confirm(t("alerts.collabStopOverridePrompt"))) {
      this.completeExplicitStop(onStopped);
    }
  };

  private stopB2Collaboration = async (
    persistence: RoomPersistence,
    onStopped?: () => void,
  ) => {
    this.stoppingRoom = persistence;
    this.queueSaveToPersistence.cancel();
    try {
      if (this.hasRoomScene) {
        this.recordLocalPageSetup();
      }
      await this.saveCollabRoomToFirebase(
        getSyncableElements(this.getSceneElementsIncludingDeleted()),
        () => this.completeExplicitStop(onStopped),
      );
    } finally {
      if (this.stoppingRoom === persistence) {
        this.stoppingRoom = undefined;
      }
    }
  };

  private completeExplicitStop = (onStopped?: () => void) => {
    // Ignore any browser state saved in other tabs during collaboration.
    resetBrowserStateVersions();

    window.history.pushState({}, APP_NAME, window.location.origin);
    this.destroySocketClient();
    LocalData.fileStorage.reset();

    const elements = this.excalidrawAPI
      .getSceneElementsIncludingDeleted()
      .map((element) => {
        if (isImageElement(element) && element.status === "saved") {
          return newElementWith(element, { status: "pending" });
        }
        return element;
      });

    this.excalidrawAPI.updateScene({
      elements,
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    onStopped?.();
  };

  private destroySocketClient = (opts?: { isUnload: boolean }) => {
    clearTimeout(this.socketInitializationTimer);
    this.queueBroadcastAllElements.cancel();
    this.queueSaveToFirebase.cancel();
    this.queueSaveToPersistence.cancel();
    this.loadImageFiles.cancel();
    this.resolveRoomInitialization?.();
    this.resolveRoomInitialization = undefined;
    this.roomStart = undefined;
    this.fallbackInitializationHandler = null;
    this.roomPersistence?.close();
    this.roomPersistence = undefined;
    this.stoppingRoom = undefined;
    this.lastBroadcastedOrReceivedSceneVersion = -1;
    this.hasRoomScene = false;
    this.roomPageSetup = null;
    this.portal.close();
    this.fileManager.reset();
    this.fileManager = this.createRoomFileManager();
    this.followedBy = new Set();
    if (!opts?.isUnload) {
      this.setIsCollaborating(false);
      this.setActiveRoomLink(null);
      appJotaiStore.set(userToFollowAtom, null);
      this.collaborators = new Map();
      this.excalidrawAPI.updateScene({
        collaborators: this.collaborators,
      });
      LocalData.resumeSave("collaboration");
    }
  };

  private fetchImageFilesFromFirebase = async (opts: {
    elements: readonly ExcalidrawElement[];
    /**
     * Indicates whether to fetch files that are errored or pending and older
     * than 10 seconds.
     *
     * Use this as a mechanism to fetch files which may be ok but for some
     * reason their status was not updated correctly.
     */
    forceFetchFiles?: boolean;
  }) => {
    const manager = this.fileManager;
    const persistence = this.roomPersistence;
    const unfetchedImages = opts.elements
      .filter((element) => {
        return (
          isInitializedImageElement(element) &&
          !manager.isFileTracked(element.fileId) &&
          !element.isDeleted &&
          (opts.forceFetchFiles
            ? persistence ||
              element.status !== "pending" ||
              Date.now() - element.updated > 10000
            : element.status === "saved")
        );
      })
      .map((element) => (element as InitializedExcalidrawImageElement).fileId);

    const result = await manager.getFiles(unfetchedImages);
    return manager === this.fileManager
      ? result
      : { loadedFiles: [], erroredFiles: new Map<FileId, true>() };
  };

  private decryptPayload = async (
    iv: Uint8Array<ArrayBuffer>,
    encryptedData: ArrayBuffer,
    decryptionKey: string,
  ): Promise<ValueOf<SocketUpdateDataSource>> => {
    try {
      const decrypted = await decryptData(iv, encryptedData, decryptionKey);

      const decodedData = new TextDecoder("utf-8").decode(
        new Uint8Array(decrypted),
      );
      return JSON.parse(decodedData);
    } catch (error) {
      window.alert(t("alerts.decryptFailed"));
      console.error(error);
      return {
        type: WS_SUBTYPES.INVALID_RESPONSE,
      };
    }
  };

  private fallbackInitializationHandler: null | (() => any) = null;
  // The socket can be ready to send after a fallback that found no scene.
  // Socket readiness after a fallback does not imply a full room scene.
  hasRoomScene = false;

  startCollaboration = async (
    existingRoomLinkData: null | { roomId: string; roomKey: string },
  ) => {
    if (!this.state.username) {
      import("@excalidraw/random-username").then(({ getRandomUsername }) => {
        const username = getRandomUsername();
        this.setUsername(username);
      });
    }

    if (this.portal.socket || this.roomStart) {
      if (
        !existingRoomLinkData ||
        (!this.roomPersistence &&
          !isPersistenceId(existingRoomLinkData.roomId)) ||
        (this.portal.roomId === existingRoomLinkData.roomId &&
          this.portal.roomKey === existingRoomLinkData.roomKey)
      ) {
        return null;
      }
      this.stopCollaboration(false);
    }

    const starting = Symbol();
    this.roomStart = starting;
    let roomId;
    let roomKey;

    if (existingRoomLinkData) {
      ({ roomId, roomKey } = existingRoomLinkData);
    } else {
      ({ roomId, roomKey } = await generateCollaborationLinkData());
      if (this.roomStart !== starting) {
        return null;
      }
      window.history.pushState(
        {},
        APP_NAME,
        getCollaborationLink({ roomId, roomKey }),
      );
    }

    // TODO: `ImportedDataState` type here seems abused
    const scenePromise = resolvablePromise<
      | (ImportedDataState & { elements: readonly OrderedExcalidrawElement[] })
      | null
    >();
    this.resolveRoomInitialization = () => scenePromise.resolve(null);

    this.setIsCollaborating(true);
    LocalData.pauseSave("collaboration");

    const { default: socketIOClient } = await import(
      /* webpackChunkName: "socketIoClient" */ "socket.io-client"
    );

    if (this.roomStart !== starting) {
      return null;
    }
    const fallbackInitializationHandler = () => {
      this.initializeRoom({
        roomLinkData: existingRoomLinkData,
        fetchScene: true,
      }).then((scene) => {
        scenePromise.resolve(scene);
      });
    };
    this.fallbackInitializationHandler = fallbackInitializationHandler;

    try {
      this.portal.socket = this.portal.open(
        socketIOClient(import.meta.env.VITE_APP_WS_SERVER_URL, {
          transports: ["websocket", "polling"],
        }),
        roomId,
        roomKey,
      );

      if (isPersistenceId(roomId)) {
        this.roomPersistence = new RoomPersistence(roomId, roomKey);
      }
      this.portal.socket.once("connect_error", fallbackInitializationHandler);
    } catch (error: any) {
      console.error(error);
      this.setErrorDialog(error.message);
      this.destroySocketClient();
      return null;
    }

    if (existingRoomLinkData) {
      // when joining existing room, don't merge it with current scene data
      this.excalidrawAPI.resetScene();
    } else {
      this.hasRoomScene = true;
      const elements = this.excalidrawAPI.getSceneElements().map((element) => {
        if (isImageElement(element) && element.status === "saved") {
          return newElementWith(element, { status: "pending" });
        }
        return element;
      });
      // remove deleted elements from elements array to ensure we don't
      // expose potentially sensitive user data in case user manually deletes
      // existing elements (or clears scene), which would otherwise be persisted
      // to database even if deleted before creating the room.
      this.excalidrawAPI.updateScene({
        elements,
        captureUpdate: CaptureUpdateAction.NEVER,
      });

      // The first room handshake records and saves the creator's page setup.
    }

    // fallback in case you're not alone in the room but still don't receive
    // initial SCENE_INIT message
    this.socketInitializationTimer = window.setTimeout(
      fallbackInitializationHandler,
      INITIAL_SCENE_UPDATE_TIMEOUT,
    );

    const roomSocket = this.portal.socket;
    const persistence = this.roomPersistence;
    if (persistence) {
      let needsRefresh = false;
      roomSocket.on("disconnect", () => {
        needsRefresh = true;
        this.portal.socketInitialized = false;
        this.queueBroadcastAllElements.cancel();
      });
      roomSocket.on("connect", async () => {
        if (!needsRefresh || this.portal.socket !== roomSocket) {
          return;
        }
        try {
          await persistence.refresh(this.applyPersistenceWinner);
          if (roomSocket === this.portal.socket && roomSocket.connected) {
            needsRefresh = false;
            this.portal.socketInitialized = true;
            this.portal.broadcastScene(
              WS_SUBTYPES.UPDATE,
              this.getSceneElementsIncludingDeleted(),
              true,
            );
            this.queueSaveToPersistence();
          }
        } catch (error) {
          if (this.portal.socket === roomSocket && error instanceof Error) {
            this.setErrorIndicator(t("errors.collabSaveFailed"));
          }
        }
      });
    }
    // All socket listeners are moving to Portal
    this.portal.socket.on(
      "client-broadcast",
      async (encryptedData: ArrayBuffer, iv: Uint8Array<ArrayBuffer>) => {
        if (!this.portal.roomKey || this.portal.socket !== roomSocket) {
          return;
        }

        const decryptedData = await this.decryptPayload(
          iv,
          encryptedData,
          this.portal.roomKey,
        );

        if (this.portal.socket !== roomSocket) {
          return;
        }
        switch (decryptedData.type) {
          case WS_SUBTYPES.INVALID_RESPONSE:
            return;
          case WS_SUBTYPES.INIT: {
            this.applyRemotePageSettings(
              decryptedData.payload.pageSetup ?? LEGACY_ROOM_PAGE_SETUP,
            );
            if (!this.hasRoomScene) {
              this.hasRoomScene = true;
              this.initializeRoom({ fetchScene: false });
              const reconciledElements = this._reconcileElements(
                toBrandedType<readonly RemoteExcalidrawElement[]>(
                  decryptedData.payload.elements,
                ),
              );
              this.handleRemoteSceneUpdate(reconciledElements);
              scenePromise.resolve({
                elements: reconciledElements,
                appState: this.roomPageSetup?.settings,
                scrollToContent: true,
              });
            }
            break;
          }
          case WS_SUBTYPES.UPDATE:
            if (decryptedData.payload.pageSetup) {
              this.applyRemotePageSettings(decryptedData.payload.pageSetup);
            }
            this.handleRemoteSceneUpdate(
              this._reconcileElements(
                toBrandedType<readonly RemoteExcalidrawElement[]>(
                  decryptedData.payload.elements,
                ),
              ),
            );
            break;
          case WS_SUBTYPES.MOUSE_LOCATION: {
            const { pointer, button, username, selectedElementIds } =
              decryptedData.payload;

            const socketId: SocketUpdateDataSource["MOUSE_LOCATION"]["payload"]["socketId"] =
              decryptedData.payload.socketId ||
              // @ts-ignore legacy, see #2094 (#2097)
              decryptedData.payload.socketID;

            this.updateCollaborator(socketId, {
              pointer,
              button,
              selectedElementIds,
              username,
            });

            break;
          }

          case WS_SUBTYPES.USER_VISIBLE_SCENE_BOUNDS: {
            const { sceneBounds, socketId } = decryptedData.payload;

            const userToFollow = appJotaiStore.get(userToFollowAtom);

            // we're not following the user
            // (shouldn't happen, but could be late message or bug upstream)
            if (userToFollow?.socketId !== socketId) {
              console.warn(
                `receiving remote client's (from ${socketId}) viewport bounds even though we're not subscribed to it!`,
              );
              return;
            }

            // cross-follow case, ignore updates in this case
            if (this.followedBy.has(userToFollow.socketId)) {
              return;
            }

            const appState = this.excalidrawAPI.getAppState();

            this.excalidrawAPI.updateScene({
              appState: zoomToFitBounds({
                appState,
                bounds: sceneBounds,
                fit: "contain",
              }).appState,
            });

            break;
          }

          case WS_SUBTYPES.IDLE_STATUS: {
            const { userState, socketId, username } = decryptedData.payload;
            this.updateCollaborator(socketId, {
              userState,
              username,
            });
            break;
          }

          default: {
            assertNever(decryptedData, null);
          }
        }
      },
    );

    this.portal.socket.on("first-in-room", async () => {
      if (this.portal.socket !== roomSocket) {
        return;
      }
      roomSocket.off("first-in-room");
      const sceneData = await this.initializeRoom({
        fetchScene: true,
        roomLinkData: existingRoomLinkData,
      });
      scenePromise.resolve(sceneData);
    });

    this.portal.socket.on(
      WS_EVENTS.USER_FOLLOW_ROOM_CHANGE,
      (followedBy: SocketId[]) => {
        if (this.portal.socket !== roomSocket) {
          return;
        }
        this.followedBy = new Set(followedBy);

        this.relayVisibleSceneBounds({ force: true });
      },
    );

    this.initializeIdleDetector();

    this.setActiveRoomLink(window.location.href);

    return scenePromise;
  };

  private initializeRoom = async ({
    fetchScene,
    roomLinkData,
  }:
    | {
        fetchScene: true;
        roomLinkData: { roomId: string; roomKey: string } | null;
      }
    | { fetchScene: false; roomLinkData?: null }) => {
    clearTimeout(this.socketInitializationTimer!);
    if (this.portal.socket && this.fallbackInitializationHandler) {
      this.portal.socket.off(
        "connect_error",
        this.fallbackInitializationHandler,
      );
    }
    const socket = this.portal.socket;
    if (fetchScene && roomLinkData && socket) {
      const persistence = this.roomPersistence;
      try {
        if (persistence) {
          await persistence.refresh(this.applyPersistenceWinner);
          if (this.portal.socket === socket && this.hasRoomScene) {
            return {
              elements: this.getSceneElementsIncludingDeleted(),
              appState: this.roomPageSetup?.settings,
              scrollToContent: true,
            };
          }
          return null;
        }
        const scene = await loadFromFirebase(
          roomLinkData.roomId,
          roomLinkData.roomKey,
          socket,
        );
        if (this.portal.socket !== socket || this.hasRoomScene) {
          return null;
        }
        this.applyRemotePageSettings(
          scene?.pageSetup ?? LEGACY_ROOM_PAGE_SETUP,
        );
        if (scene) {
          this.hasRoomScene = true;
          return {
            elements: this._reconcileElements(
              toBrandedType<readonly RemoteExcalidrawElement[]>(scene.elements),
            ),
            appState: this.roomPageSetup?.settings,
            scrollToContent: true,
          };
        }
      } catch (error) {
        if (persistence) {
          if (this.portal.socket === socket) {
            this.setErrorDialog(t("alerts.decryptFailed"));
          }
          return null;
        }
        console.error(error);
        if (this.portal.socket === socket && !this.hasRoomScene) {
          this.applyRemotePageSettings(LEGACY_ROOM_PAGE_SETUP);
        }
      } finally {
        if (this.portal.socket === socket) {
          this.portal.socketInitialized = true;
        }
      }
    } else {
      if (fetchScene && !roomLinkData && !this.roomPageSetup) {
        this.recordLocalPageSetup();
      }
      this.portal.socketInitialized = true;
      if (this.hasRoomScene) {
        this.queueRoomSave();
      }
    }
    return null;
  };

  private _reconcileElements = (
    remoteElements: readonly RemoteExcalidrawElement[],
  ): ReconciledExcalidrawElement[] => {
    const appState = this.excalidrawAPI.getAppState();

    const existingElements = this.getSceneElementsIncludingDeleted();

    // NOTE ideally we restore _after_ reconciliation but we can't do that
    // as we'd regenerate even elements such as appState.newElement which would
    // break the state
    remoteElements = restoreElements(remoteElements, existingElements);

    let reconciledElements = reconcileElements(
      existingElements,
      remoteElements,
      appState,
    );

    reconciledElements = bumpElementVersions(
      reconciledElements,
      existingElements,
    );

    // Avoid broadcasting to the rest of the collaborators the scene
    // we just received!
    // Note: this needs to be set before updating the scene as it
    // synchronously calls render.
    this.setLastBroadcastedOrReceivedSceneVersion(
      getSceneVersion(reconciledElements),
    );

    return reconciledElements;
  };

  private loadImageFiles = throttle(async () => {
    const socket = this.portal.socket;
    const { loadedFiles, erroredFiles } =
      await this.fetchImageFilesFromFirebase({
        elements: this.excalidrawAPI.getSceneElementsIncludingDeleted(),
      });

    if (this.portal.socket !== socket) {
      return;
    }
    this.excalidrawAPI.addFiles(loadedFiles);

    updateStaleImageStatuses({
      excalidrawAPI: this.excalidrawAPI,
      erroredFiles,
      elements: this.excalidrawAPI.getSceneElementsIncludingDeleted(),
    });
  }, LOAD_IMAGES_TIMEOUT);

  private handleRemoteSceneUpdate = (
    elements: ReconciledExcalidrawElement[],
  ) => {
    this.excalidrawAPI.updateScene({
      elements,
      captureUpdate: CaptureUpdateAction.NEVER,
    });

    this.loadImageFiles();
  };

  private applyPersistenceWinner = (scene: {
    readonly elements: readonly OrderedExcalidrawElement[];
    readonly pageSetup: RoomPageSetup;
  }) => {
    this.hasRoomScene = true;
    this.applyRemotePageSettings(scene.pageSetup);
    this.handleRemoteSceneUpdate(
      this._reconcileElements(
        toBrandedType<readonly RemoteExcalidrawElement[]>(scene.elements),
      ),
    );
  };

  private onPointerMove = () => {
    if (this.idleTimeoutId) {
      window.clearTimeout(this.idleTimeoutId);
      this.idleTimeoutId = null;
    }

    this.idleTimeoutId = window.setTimeout(this.reportIdle, IDLE_THRESHOLD);

    if (!this.activeIntervalId) {
      this.activeIntervalId = window.setInterval(
        this.reportActive,
        ACTIVE_THRESHOLD,
      );
    }
  };

  private onVisibilityChange = () => {
    if (document.hidden) {
      if (this.idleTimeoutId) {
        window.clearTimeout(this.idleTimeoutId);
        this.idleTimeoutId = null;
      }
      if (this.activeIntervalId) {
        window.clearInterval(this.activeIntervalId);
        this.activeIntervalId = null;
      }
      this.onIdleStateChange(UserIdleState.AWAY);
    } else {
      this.idleTimeoutId = window.setTimeout(this.reportIdle, IDLE_THRESHOLD);
      this.activeIntervalId = window.setInterval(
        this.reportActive,
        ACTIVE_THRESHOLD,
      );
      this.onIdleStateChange(UserIdleState.ACTIVE);
    }
  };

  private reportIdle = () => {
    this.onIdleStateChange(UserIdleState.IDLE);
    if (this.activeIntervalId) {
      window.clearInterval(this.activeIntervalId);
      this.activeIntervalId = null;
    }
  };

  private reportActive = () => {
    this.onIdleStateChange(UserIdleState.ACTIVE);
  };

  private initializeIdleDetector = () => {
    document.addEventListener(EVENT.POINTER_MOVE, this.onPointerMove);
    document.addEventListener(EVENT.VISIBILITY_CHANGE, this.onVisibilityChange);
  };

  setCollaborators(sockets: SocketId[]) {
    const collaborators: InstanceType<typeof Collab>["collaborators"] =
      new Map();
    for (const socketId of sockets) {
      const isCurrentUser = socketId === this.portal.socket?.id;
      collaborators.set(
        socketId,
        Object.assign(
          // we never receive our own broadcasts, so we need to seed
          // our own collaborator entry with the local username
          isCurrentUser ? { username: this.state.username } : {},
          this.collaborators.get(socketId),
          { isCurrentUser },
        ),
      );
    }
    this.collaborators = collaborators;
    this.excalidrawAPI.updateScene({ collaborators });

    // unfollow if the followed user left the room
    const userToFollow = appJotaiStore.get(userToFollowAtom);
    if (userToFollow && !collaborators.has(userToFollow.socketId)) {
      this.setUserToFollow(null);
    }
  }

  updateCollaborator = (socketId: SocketId, updates: Partial<Collaborator>) => {
    const isCurrentUser = socketId === this.portal.socket?.id;
    const collaborators = new Map(this.collaborators);
    const user: Mutable<Collaborator> = Object.assign(
      // we never receive our own broadcasts, so we need to seed
      // our own collaborator entry with the local username
      isCurrentUser ? { username: this.state.username } : {},
      collaborators.get(socketId),
      updates,
      { isCurrentUser },
    );
    collaborators.set(socketId, user);
    this.collaborators = collaborators;

    this.excalidrawAPI.updateScene({
      collaborators,
    });
  };

  public setLastBroadcastedOrReceivedSceneVersion = (version: number) => {
    this.lastBroadcastedOrReceivedSceneVersion = version;
  };

  public getLastBroadcastedOrReceivedSceneVersion = () => {
    return this.lastBroadcastedOrReceivedSceneVersion;
  };

  public getSceneElementsIncludingDeleted = () => {
    return this.excalidrawAPI.getSceneElementsIncludingDeleted();
  };

  private roomPageSetup: RoomPageSetup | null = null;

  getRoomPageSetup = () => this.roomPageSetup;

  private recordLocalPageSetup = () => {
    const socketId = this.roomPersistence?.pageActor ?? this.portal.socket?.id;
    if (!socketId) {
      return false;
    }
    const settings = getCollabPageSettings(this.excalidrawAPI.getAppState());
    if (
      this.roomPageSetup &&
      samePageSettings(settings, this.roomPageSetup.settings)
    ) {
      return false;
    }
    // Advance past the last observed revision even if the local clock is behind.
    this.roomPageSetup = {
      settings,
      updatedAt: Math.max(Date.now(), (this.roomPageSetup?.updatedAt ?? 0) + 1),
      socketId,
    };
    return true;
  };

  applyRemotePageSettings = (pageSetup: RoomPageSetup) => {
    if (
      this.roomPageSetup &&
      compareRoomPageSetup(pageSetup, this.roomPageSetup) <= 0
    ) {
      return;
    }
    const settings = getCollabPageSettings(pageSetup.settings);
    // Register the revision before React's onChange.
    this.roomPageSetup = {
      settings,
      updatedAt: pageSetup.updatedAt,
      socketId: pageSetup.socketId,
    };
    if (!samePageSettings(settings, this.excalidrawAPI.getAppState())) {
      this.excalidrawAPI.updateScene({
        appState: settings,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
  };

  onPointerUpdate = throttle(
    (payload: {
      pointer: SocketUpdateDataSource["MOUSE_LOCATION"]["payload"]["pointer"];
      button: SocketUpdateDataSource["MOUSE_LOCATION"]["payload"]["button"];
      pointersMap: Gesture["pointers"];
    }) => {
      payload.pointersMap.size < 2 &&
        this.portal.socket &&
        this.portal.broadcastMouseLocation(payload);
    },
    CURSOR_SYNC_TIMEOUT,
  );

  relayVisibleSceneBounds = (props?: { force: boolean }) => {
    if (this.portal.socket && (this.followedBy.size > 0 || props?.force)) {
      this.portal.broadcastVisibleSceneBounds(
        {
          sceneBounds: getVisibleSceneBounds(this.excalidrawAPI.getAppState()),
        },
        `follow@${this.portal.socket.id}`,
      );
    }
  };

  onIdleStateChange = (userState: UserIdleState) => {
    this.portal.broadcastIdleChange(userState);
  };

  broadcastElements = (elements: readonly OrderedExcalidrawElement[]) => {
    const pageChangedOffline =
      this.roomPersistence && this.hasRoomScene
        ? this.recordLocalPageSetup()
        : false;
    if (
      !this.hasRoomScene ||
      !this.portal.isOpen() ||
      !this.portal.socket?.id
    ) {
      return;
    }
    const pageChanged = this.roomPersistence
      ? pageChangedOffline
      : this.recordLocalPageSetup();
    const sceneVersion = getSceneVersion(elements);
    const elementsChanged =
      sceneVersion > this.getLastBroadcastedOrReceivedSceneVersion();
    if (elementsChanged || pageChanged) {
      this.portal.broadcastScene(WS_SUBTYPES.UPDATE, elements, false);
    }
    if (elementsChanged) {
      this.lastBroadcastedOrReceivedSceneVersion = sceneVersion;
      this.queueBroadcastAllElements();
    }
  };

  syncElements = (elements: readonly OrderedExcalidrawElement[]) => {
    this.broadcastElements(elements);
    if (this.hasRoomScene) {
      this.queueRoomSave();
    }
  };

  queueBroadcastAllElements = throttle(() => {
    this.portal.broadcastScene(
      WS_SUBTYPES.UPDATE,
      this.getSceneElementsIncludingDeleted(),
      true,
    );
    const currentVersion = this.getLastBroadcastedOrReceivedSceneVersion();
    const newVersion = Math.max(
      currentVersion,
      getSceneVersion(this.getSceneElementsIncludingDeleted()),
    );
    this.setLastBroadcastedOrReceivedSceneVersion(newVersion);
  }, SYNC_FULL_SCENE_INTERVAL_MS);

  queueSaveToFirebase = throttle(
    () => {
      if (this.portal.socketInitialized) {
        this.saveCollabRoomToFirebase(
          getSyncableElements(
            this.excalidrawAPI.getSceneElementsIncludingDeleted(),
          ),
        );
      }
    },
    SYNC_FULL_SCENE_INTERVAL_MS,
    { leading: false },
  );

  private queueRoomSave = () => {
    if (this.roomPersistence) {
      this.queueSaveToPersistence();
    } else {
      this.queueSaveToFirebase();
    }
  };

  private queueSaveToPersistence = throttle(
    () => {
      if (this.portal.isOpen()) {
        this.saveCollabRoomToFirebase(
          getSyncableElements(this.getSceneElementsIncludingDeleted()),
        );
      }
    },
    1000,
    { leading: false },
  );

  setUserToFollow = (userToFollow: UserToFollow | null) => {
    const prev = appJotaiStore.get(userToFollowAtom) ?? null;

    if (prev?.socketId !== userToFollow?.socketId && this.portal.socket) {
      // leave the previous user's follow room before joining the next one
      if (prev) {
        this.portal.broadcastUserFollowed({
          userToFollow: prev,
          action: "UNFOLLOW",
        });
      }
      if (userToFollow) {
        this.portal.broadcastUserFollowed({
          userToFollow,
          action: "FOLLOW",
        });
      }
    }

    appJotaiStore.set(userToFollowAtom, userToFollow);
  };

  setUsername = (username: string) => {
    this.setState({ username });
    saveUsernameToLocalStorage(username);

    // keep our own collaborator entry in sync
    const socketId = this.portal.socket?.id as SocketId | undefined;
    if (socketId && this.collaborators.has(socketId)) {
      this.updateCollaborator(socketId, { username });
    }
  };

  getUsername = () => this.state.username;

  setActiveRoomLink = (activeRoomLink: string | null) => {
    this.setState({ activeRoomLink });
    appJotaiStore.set(activeRoomLinkAtom, activeRoomLink);
  };

  getActiveRoomLink = () => this.state.activeRoomLink;

  setErrorIndicator = (errorMessage: string | null) => {
    appJotaiStore.set(collabErrorIndicatorAtom, {
      message: errorMessage,
      nonce: Date.now(),
    });
  };

  resetErrorIndicator = (resetDialogNotifiedErrors = false) => {
    appJotaiStore.set(collabErrorIndicatorAtom, { message: null, nonce: 0 });
    if (resetDialogNotifiedErrors) {
      this.setState({
        dialogNotifiedErrors: {},
      });
    }
  };

  setErrorDialog = (errorMessage: string | null) => {
    this.setState({
      errorMessage,
    });
  };

  render() {
    const { errorMessage } = this.state;

    return (
      <>
        {errorMessage != null && (
          <ErrorDialog onClose={() => this.setErrorDialog(null)}>
            {errorMessage}
          </ErrorDialog>
        )}
      </>
    );
  }
}

declare global {
  interface Window {
    collab: InstanceType<typeof Collab>;
  }
}

if (isTestEnv() || isDevEnv()) {
  window.collab = window.collab || ({} as Window["collab"]);
}

export default Collab;

export type TCollabClass = Collab;

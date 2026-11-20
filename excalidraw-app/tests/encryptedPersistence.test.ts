import { webcrypto } from "node:crypto";

import { toBrandedType } from "@excalidraw/common";
import { syncInvalidIndices } from "@excalidraw/element";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileId } from "@excalidraw/element/types";

import type { BinaryFileData, DataURL } from "@excalidraw/excalidraw/types";

import { importFromBackend, LEGACY_ROOM_PAGE_SETUP } from "../data";
import { putPersistenceFile } from "../data/persistenceFiles";
import { RoomPersistence } from "../data/persistenceRoom";
import { publishShare } from "../data/persistenceShare";
import { openScene, sealScene } from "../data/persistenceWire";

import type { RoomPageSetup } from "../data";

const id = `b2-${"a".repeat(32)}`;
const key = "AAAAAAAAAAAAAAAAAAAAAA";
const file: BinaryFileData = {
  id: toBrandedType<FileId>("image-id"),
  dataURL: toBrandedType<DataURL>("data:image/png;base64,AAECAwQ="),
  mimeType: "image/png",
  created: 1,
};

describe("encrypted persistence", () => {
  beforeEach(() => vi.stubGlobal("crypto", webcrypto));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("replays byte-identical attachment ciphertext if the response is lost", async () => {
    const transmitted: BodyInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, request: RequestInit) => {
      if (request.body) {
        transmitted.push(request.body);
      }
      if (transmitted.length === 1) {
        throw new TypeError("connection lost after upload");
      }
      return new Response(null, { status: 204 });
    });

    await putPersistenceFile({ kind: "rooms", id, key }, file);

    expect(transmitted).toHaveLength(2);
    expect(transmitted[1]).toEqual(transmitted[0]);
  });

  it("does not publish a reserved share when its attachment is rejected", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(
        `${init.method}:${url.includes("/files/") ? "attachment" : "share"}`,
      );
      return new Response(null, { status: init.method === "POST" ? 204 : 413 });
    });
    const image = API.createElement({ type: "image", fileId: file.id });

    await expect(
      publishShare([image], {}, { [file.id]: file }),
    ).rejects.toMatchObject({ status: 413 });

    expect(requests).toEqual(["POST:share", "PUT:attachment"]);
  });

  it("keeps known B2 links off legacy storage when authentication fails", async () => {
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    const encrypted = await sealScene(
      key,
      JSON.stringify({ elements: [], appState: {} }),
    );
    const fetchShare = vi.fn(async () => Response.json(encrypted));
    vi.stubGlobal("fetch", fetchShare);

    await expect(
      importFromBackend(id, "BBBBBBBBBBBBBBBBBBBBBA"),
    ).resolves.toEqual({});

    expect(fetchShare).toHaveBeenCalledTimes(1);
    expect(fetchShare).toHaveBeenCalledWith(
      `/api/shares/${id}`,
      expect.anything(),
    );
  });

  it("continues to route a legacy lookalike share to the legacy backend", async () => {
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    const get = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", get);
    const legacyId = "b2-0123456789abcdef01";

    await importFromBackend(legacyId, key);

    expect(get).toHaveBeenCalledExactlyOnceWith(
      `${import.meta.env.VITE_APP_BACKEND_V2_GET_URL}${legacyId}`,
    );
  });

  it("retries room CAS only after applying the winner's independent page edit", async () => {
    const room = new RoomPersistence(id, key);
    const page: RoomPageSetup = {
      settings: {
        pagePreset: "A5",
        pageOrientation: "landscape",
        pageModeEnabled: true,
      },
      updatedAt: 50,
      socketId: "winner",
    };
    let currentPage = LEGACY_ROOM_PAGE_SETUP;
    const seal = await sealScene(
      key,
      JSON.stringify({ elements: [], pageSetup: page }),
    );
    const requests: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (typeof init.body === "string") {
        const attempt = JSON.parse(init.body);
        requests.push({
          revision: attempt.baseRevision,
          snapshot: await openScene(key, attempt),
        });
        return requests.length === 1
          ? Response.json({ currentRevision: 1 }, { status: 409 })
          : Response.json({ revision: 2 });
      }
      return requests.length
        ? Response.json({ ...seal, revision: 1, fileIds: [] })
        : new Response(null, { status: 404 });
    });
    const shape = API.createElement({
      type: "rectangle",
      id: "independent-shape",
    });
    const elements = syncInvalidIndices([shape]);

    await room.save(
      () => ({ elements, pageSetup: currentPage, files: {} }),
      ({ pageSetup }) => {
        currentPage = pageSetup;
      },
    );

    expect(requests).toEqual([
      {
        revision: 0,
        snapshot: { elements, pageSetup: LEGACY_ROOM_PAGE_SETUP },
      },
      { revision: 1, snapshot: { elements, pageSetup: page } },
    ]);
    room.close();
  });
});

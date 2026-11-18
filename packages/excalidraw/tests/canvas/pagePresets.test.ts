import { getPageDimensions } from "@excalidraw/common";
import * as Element from "@excalidraw/element";
import rough from "roughjs/bin/rough";

import {
  actionChangePagePreset,
  actionTogglePageOrientation,
} from "../../actions/actionCanvas";
import {
  cleanAppStateForExport,
  clearAppStateForLocalStorage,
  clearAppStateForDatabase,
  getDefaultAppState,
} from "../../appState";
import { restoreAppState } from "../../data/restore";
import * as StaticScene from "../../renderer/staticScene";
import { Renderer } from "../../scene/Renderer";

import type {
  RenderableElementsMap,
  StaticCanvasRenderConfig,
} from "../../scene/types";
import type { AppState } from "../../types";

describe("pagePresets", () => {
  describe("dimensions at 96 DPI", () => {
    it("returns correct dimensions for A4 portrait and landscape", () => {
      const a4Portrait = getPageDimensions("A4", "portrait");
      expect(a4Portrait).not.toBeNull();
      expect(a4Portrait?.width).toBe(793.7);
      expect(a4Portrait?.height).toBe(1122.52);

      const a4Landscape = getPageDimensions("A4", "landscape");
      expect(a4Landscape).not.toBeNull();
      expect(a4Landscape?.width).toBe(1122.52);
      expect(a4Landscape?.height).toBe(793.7);
    });

    it("returns correct dimensions for A5 portrait and landscape", () => {
      const a5Portrait = getPageDimensions("A5", "portrait");
      expect(a5Portrait).not.toBeNull();
      expect(a5Portrait?.width).toBe(559.37);
      expect(a5Portrait?.height).toBe(793.7);

      const a5Landscape = getPageDimensions("A5", "landscape");
      expect(a5Landscape).not.toBeNull();
      expect(a5Landscape?.width).toBe(793.7);
      expect(a5Landscape?.height).toBe(559.37);
    });

    it("returns null for unknown preset or null", () => {
      expect(getPageDimensions(null)).toBeNull();
      expect(getPageDimensions("UNKNOWN" as any)).toBeNull();
    });
  });

  describe("actions center preservation", () => {
    const createBaseAppState = (overrides?: Partial<AppState>): AppState =>
      ({
        ...getDefaultAppState(),
        width: 1000,
        height: 800,
        offsetTop: 0,
        offsetLeft: 0,
        pagePreset: "A4",
        pageOrientation: "portrait",
        pageModeEnabled: true,
        scrollX: 100,
        scrollY: 200,
        zoom: { value: 1 as any },
        ...overrides,
      } as AppState);

    const center = (state: AppState) => {
      const dims = getPageDimensions(state.pagePreset, state.pageOrientation);
      if (!dims) {
        throw new Error("Expected a paper preset");
      }
      const zoom = state.zoom.value;
      const left = (-dims.width / 2 + state.scrollX) * zoom;
      const top = (-dims.height / 2 + state.scrollY) * zoom;
      return [left + (dims.width * zoom) / 2, top + (dims.height * zoom) / 2];
    };

    it.each([0.5, 1, 2])(
      "keeps the rendered center at zoom %s",
      async (zoom) => {
        let state = createBaseAppState({
          zoom: { value: zoom as AppState["zoom"]["value"] },
          scrollX: 138.5,
          scrollY: 72.25,
        });
        const initialCenter = center(state);
        for (const [preset, orientation] of [
          ["A5", "portrait"],
          ["A4", "portrait"],
          ["A4", "landscape"],
          ["A5", "landscape"],
          [null, "landscape"],
          ["A4", "landscape"],
          [null, "landscape"],
          ["A5", "landscape"],
        ] as const) {
          const result = await (state.pagePreset === preset
            ? actionTogglePageOrientation.perform([], state)
            : actionChangePagePreset.perform(
                [],
                state,
                { preset },
                window.h.app,
              ));
          if (!result) {
            throw new Error("Expected a page setup update");
          }
          expect(result).not.toHaveProperty("elements");
          state = { ...state, ...result.appState };
          expect(state.pagePreset).toBe(preset);
          expect(state.pageOrientation).toBe(orientation);
          expect(state.pageModeEnabled).toBe(preset !== null);
          if (preset) {
            expect(center(state)[0]).toBeCloseTo(initialCenter[0], 5);
            expect(center(state)[1]).toBeCloseTo(initialCenter[1], 5);
          }
        }
      },
    );

    it.each([0.5, 1, 2])(
      "centers an off-screen sheet on entry at zoom %s",
      async (zoom) => {
        const state = createBaseAppState({
          pagePreset: null,
          pageModeEnabled: false,
          scrollX: -37,
          scrollY: 96,
          zoom: { value: zoom as AppState["zoom"]["value"] },
        });
        const result = await actionChangePagePreset.perform(
          [],
          state,
          { preset: "A4" },
          window.h.app,
        );
        if (!result) {
          throw new Error("Expected a page setup update");
        }
        expect(center({ ...state, ...result.appState })).toEqual([500, 400]);
      },
    );
  });

  describe("paper sheet rendering", () => {
    type RectCall = {
      type: string;
      props: { x: number; y: number; width: number; height: number };
    };

    const renderSheet = (appState: Partial<AppState>) => {
      const scene = new Element.Scene([], { skipValidation: true });
      const renderer = new Renderer(scene);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 500;
      const context = canvas.getContext("2d") as any;
      context.__clearEvents();

      const state = {
        ...getDefaultAppState(),
        width: 500,
        height: 500,
        offsetLeft: 0,
        offsetTop: 0,
        scrollX: 0,
        scrollY: 0,
        zoom: { value: 1 as AppState["zoom"]["value"] },
        ...appState,
      } as AppState;

      const { elementsMap } = renderer.getRenderableElements({
        ...state,
        selectedElements: [],
      });

      StaticScene.renderStaticScene({
        canvas,
        rc: rough.canvas(canvas),
        scale: 1,
        elementsMap: elementsMap as RenderableElementsMap,
        allElementsMap: scene.getNonDeletedElementsMap(),
        visibleElements: [],
        appState: state,
        renderConfig: {
          imageCache: new Map(),
          renderGrid: false,
          isExporting: false,
          canvasBackgroundColor: "#fff",
          embedsValidationStatus: new Map(),
          elementsPendingErasure: new Set(),
          pendingFlowchartNodes: null,
          theme: "light",
        } as unknown as StaticCanvasRenderConfig,
      });

      const events = context.__getEvents() as RectCall[];
      return {
        strokeRects: events
          .filter((event) => event.type === "strokeRect")
          .map((event) => event.props),
        fillRects: events
          .filter((event) => event.type === "fillRect")
          .map((event) => event.props),
      };
    };

    it("draws an A4 paper sheet centered in scene space", () => {
      const { strokeRects, fillRects } = renderSheet({
        pageModeEnabled: true,
        pagePreset: "A4",
        pageOrientation: "portrait",
      });

      expect(strokeRects).toHaveLength(1);
      expect(strokeRects[0].x).toBeCloseTo(-396.85, 2);
      expect(strokeRects[0].y).toBeCloseTo(-561.26, 2);
      expect(strokeRects[0].width).toBeCloseTo(793.7, 2);
      expect(strokeRects[0].height).toBeCloseTo(1122.52, 2);

      const sheetFill = fillRects.find((rect) => rect.width === 793.7);
      expect(sheetFill).toBeDefined();
      expect(sheetFill!.x).toBeCloseTo(-396.85, 2);
      expect(sheetFill!.y).toBeCloseTo(-561.26, 2);
    });

    it("keeps the paper sheet pinned to scene space while panning", () => {
      const panned = renderSheet({
        pageModeEnabled: true,
        pagePreset: "A4",
        pageOrientation: "portrait",
        scrollX: 200,
        scrollY: 300,
      });

      expect(panned.strokeRects).toHaveLength(1);
      const rect = panned.strokeRects[0];
      // viewport-relative origin shifts by the scroll, scene-space origin does not
      expect(rect.x).toBeCloseTo(-396.85 + 200, 2);
      expect(rect.y).toBeCloseTo(-561.26 + 300, 2);
      expect(rect.x - 200).toBeCloseTo(-396.85, 2);
      expect(rect.y - 300).toBeCloseTo(-561.26, 2);
      expect(rect.width).toBeCloseTo(793.7, 2);
      expect(rect.height).toBeCloseTo(1122.52, 2);
    });

    it("fills the whole viewport with the workspace surface at any zoom", () => {
      // the workspace fill is drawn after `context.scale(zoom)`, so it must be
      // sized in scene units or the canvas background leaks at zoom != 1
      for (const zoom of [0.5, 1, 2]) {
        const { fillRects } = renderSheet({
          pageModeEnabled: true,
          pagePreset: "A4",
          pageOrientation: "portrait",
          zoom: { value: zoom as AppState["zoom"]["value"] },
        });

        // 500 css px of canvas == 500 / zoom scene units
        const workspace = fillRects.find(
          (rect) =>
            rect.x === 0 &&
            rect.y === 0 &&
            Math.abs(rect.width - 500 / zoom) < 0.01 &&
            Math.abs(rect.height - 500 / zoom) < 0.01,
        );
        expect(workspace).toBeDefined();
      }
    });

    it("bypasses paper sheet rendering when page mode is disabled", () => {
      const { strokeRects, fillRects } = renderSheet({
        pageModeEnabled: false,
        pagePreset: "A4",
        pageOrientation: "portrait",
      });

      expect(strokeRects).toHaveLength(0);
      expect(fillRects.some((rect) => rect.width === 793.7)).toBe(false);
    });

    it("bypasses paper sheet rendering when no preset is selected", () => {
      const { strokeRects } = renderSheet({
        pageModeEnabled: true,
        pagePreset: null,
        pageOrientation: "portrait",
      });

      expect(strokeRects).toHaveLength(0);
    });
  });

  describe("AppState serialization for pagePreset and pageOrientation", () => {
    it("preserves pagePreset and pageOrientation when exporting", () => {
      const appState: Partial<AppState> = {
        ...getDefaultAppState(),
        pagePreset: "A4",
        pageOrientation: "landscape",
        pageModeEnabled: true,
      };

      const exported = cleanAppStateForExport(appState);
      expect(exported.pagePreset).toBe("A4");
      expect(exported.pageOrientation).toBe("landscape");
      expect(exported.pageModeEnabled).toBe(true);

      const restored = restoreAppState(exported, null);
      expect(restored.pagePreset).toBe("A4");
      expect(restored.pageOrientation).toBe("landscape");
      expect(restored.pageModeEnabled).toBe(true);
    });

    it("preserves pagePreset and pageOrientation in local storage and database clean functions", () => {
      const appState: Partial<AppState> = {
        ...getDefaultAppState(),
        pagePreset: "A5",
        pageOrientation: "portrait",
        pageModeEnabled: true,
      };

      const local = clearAppStateForLocalStorage(appState);
      expect(local.pagePreset).toBe("A5");
      expect(local.pageOrientation).toBe("portrait");
      expect(local.pageModeEnabled).toBe(true);

      const db = clearAppStateForDatabase(appState);
      expect(db.pagePreset).toBe("A5");
      expect(db.pageOrientation).toBe("portrait");
      expect(db.pageModeEnabled).toBe(true);
    });
  });
});

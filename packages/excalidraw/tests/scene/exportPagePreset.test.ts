import type { SceneFontAsset } from "@excalidraw/common";
import type { NonDeletedExcalidrawElement } from "@excalidraw/element/types";

import { exportScene } from "../../scene/export";
import { API } from "../helpers/api";

const getCanvasEvents = (canvas: HTMLCanvasElement) => {
  const context = canvas.getContext("2d");
  if (
    !context ||
    !("__getEvents" in context) ||
    typeof context.__getEvents !== "function"
  ) {
    throw new Error("Expected jsdom canvas instrumentation");
  }
  return context.__getEvents();
};

describe("exportPagePreset", () => {
  const dummyRectangle = API.createElement({
    type: "rectangle",
    id: "rect-1",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
  });

  const sizes = [
    ["A4", "portrait", 794, 1123, 793.7, 1122.52],
    ["A4", "landscape", 1123, 794, 1122.52, 793.7],
    ["A5", "portrait", 559, 794, 559.37, 793.7],
    ["A5", "landscape", 794, 559, 793.7, 559.37],
  ] as const;

  it.each(sizes)(
    "exports a blank %s %s at exact PNG and SVG sizes",
    async (pagePreset, pageOrientation, pw, ph, sw, sh) => {
      const data = {
        elements: [],
        appState: { pageModeEnabled: true, pagePreset, pageOrientation },
        files: null,
      };
      const canvas = await exportScene({
        type: "canvas",
        data,
        config: { canvasBackgroundColor: false },
      });
      expect([canvas.width, canvas.height]).toEqual([pw, ph]);
      expect(
        getCanvasEvents(canvas).map(({ type }: { type: string }) => type),
      ).not.toContain("strokeRect");
      const svg = await exportScene({ type: "svg", data });
      expect(svg.getAttribute("width")).toBe(String(sw));
      expect(svg.getAttribute("height")).toBe(String(sh));
      expect(svg.getAttribute("viewBox")).toBe(`0 0 ${sw} ${sh}`);
    },
  );

  it("keeps the sheet-relative offset and clips artwork at the page edges", async () => {
    const data = {
      elements: [
        API.createElement({
          type: "rectangle",
          x: -376.85,
          y: -541.26,
          width: 100,
          height: 100,
        }),
        API.createElement({
          type: "rectangle",
          x: 700,
          y: 800,
          width: 50,
          height: 50,
        }),
      ] as NonDeletedExcalidrawElement[],
      appState: {
        pageModeEnabled: true,
        pagePreset: "A4",
        pageOrientation: "portrait",
      } as const,
      files: null,
    };
    const svg = await exportScene({
      type: "svg",
      data,
      config: { position: "center" },
    });
    expect(
      svg.querySelector('g[transform^="translate(20 20)"]'),
    ).not.toBeNull();
    expect(svg.getAttribute("overflow")).toBe("hidden");

    const canvas = await exportScene({
      type: "canvas",
      data,
      config: { maxWidthOrHeight: 300 },
    });
    expect([canvas.width, canvas.height]).toEqual([212, 300]);
    const events = getCanvasEvents(canvas);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "rect",
        props: { x: 0, y: 0, width: 793.7, height: 1122.52 },
      }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: "clip" }));
    expect(events).toContainEqual(
      expect.objectContaining({ type: "translate", props: { x: 70, y: 70 } }),
    );
  });

  it("uses the selection bounds when requested and honors explicit scales", async () => {
    const data = {
      elements: [dummyRectangle] as NonDeletedExcalidrawElement[],
      appState: {
        pageModeEnabled: true,
        pagePreset: "A5",
        pageOrientation: "landscape",
      } as const,
      files: null,
    };
    const selection = await exportScene({
      type: "canvas",
      data,
      config: { exportSelectionOnly: true, padding: 0 },
    });
    expect([selection.width, selection.height]).toEqual([100, 100]);
    const scaled = await exportScene({
      type: "canvas",
      data,
      config: { scale: 3 },
    });
    expect([scaled.width, scaled.height]).toEqual([2381, 1678]);
  });

  describe("exportToSvg", () => {
    it("exports SVG with custom fontRef asserting embedded @font-face data URL", async () => {
      const customFontRef =
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as const;
      const customDataUrl = "data:font/woff2;base64,d09GMgABAAAAAA==";

      const customFontAsset: SceneFontAsset = {
        id: customFontRef,
        name: "CustomFont",
        format: "woff2",
        data: customDataUrl,
        metrics: {
          unitsPerEm: 1000,
          ascender: 800,
          descender: -200,
          lineHeight: 1.2,
        },
      };

      const textElement = API.createElement({
        type: "text",
        id: "custom-text-1",
        text: "Custom Font Test",
        fontFamily: 1,
        fontRef: customFontRef,
        x: 10,
        y: 10,
        width: 150,
        height: 30,
      });

      const svg = await exportScene({
        type: "svg",
        data: {
          elements: [textElement] as NonDeletedExcalidrawElement[],
          appState: {
            fonts: {
              [customFontRef]: customFontAsset,
            },
          },
          files: null,
        },
      });

      const styleFonts = svg.querySelector("style.style-fonts");
      expect(styleFonts).not.toBeNull();
      const cssContent = styleFonts?.textContent || "";

      expect(cssContent).toContain("@font-face");
      expect(cssContent).toContain("ExcalidrawCustom_0123456789abcdef");
      expect(cssContent).toContain(`url('${customDataUrl}')`);
      expect(cssContent).toContain("format('woff2')");
    });
  });
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["excalidraw-app/tests/firebase-access.test.ts"],
    environment: "node",
    globals: true,
  },
});

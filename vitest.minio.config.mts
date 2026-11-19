import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["api/tests/document-assets.test.ts"],
    environment: "node",
    globals: true,
  },
});

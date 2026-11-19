import { defineConfig } from "vitest/config";

import baseConfig from "./vitest.config.mts";

export default defineConfig({
  resolve: baseConfig.resolve,
  test: {
    include: [
      "excalidraw-app/tests/firebase-access.test.ts",
      "excalidraw-app/tests/auth-session.test.ts",
      "api/tests/api-routes.test.ts",
      "api/tests/db-migration.test.ts",
      "api/tests/documents.test.ts",
      "api/tests/verify-token.test.ts",
    ],
    environment: "node",
    globals: true,
  },
});

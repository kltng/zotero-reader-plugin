import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "shared/test/**/*.test.ts",
      "plugin/test/**/*.test.ts",
      "server/test/**/*.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/dist/**", "plugin/build/**"],
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});

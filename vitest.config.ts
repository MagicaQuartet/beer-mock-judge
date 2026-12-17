import path from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      // Next aliases `server-only` without the package being installed; give
      // tests the same server-side (empty) module.
      "server-only": path.resolve(__dirname, "node_modules/next/dist/compiled/server-only/empty.js"),
    },
  },
  // tsconfig has `jsx: "preserve"` for Next; tests that render components need the automatic runtime.
  esbuild: { jsx: "automatic" },
  // Agent worktrees under .claude/ are full repo copies; don't collect their tests.
  // The desktop app's tests run in its own gate (`npm --prefix desktop test`).
  test: { exclude: [...configDefaults.exclude, ".claude/**", "desktop/**"] },
});

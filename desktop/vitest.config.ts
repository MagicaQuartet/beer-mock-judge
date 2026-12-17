import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // The shell imports the repo's own helpers (the invite redaction) as the server does.
    alias: { "@": path.resolve(import.meta.dirname, "..", "src") },
  },
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
});

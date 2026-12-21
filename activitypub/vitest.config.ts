import { defineConfig } from "vitest/config";
export default defineConfig({ test: { testTimeout: 30000, pool: "forks", setupFiles: ["test/setup.ts"] } });

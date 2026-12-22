import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["acceptance/**/*.test.ts", "test/**/*.test.ts"], testTimeout: 60_000 } });

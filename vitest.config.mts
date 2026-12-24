import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = fileURLToPath(new URL("./src", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\//, replacement: `${src}/` },
      // `server-only` throws outside a React Server bundle; tests run server code directly.
      { find: /^server-only$/, replacement: `${src}/test/server-only-stub.ts` },
    ],
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    env: {
      // Dummy values: src/lib/env.ts validates these at import. No network is used.
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
      META_GRAPH_VERSION: "v27.0",
    },
  },
});

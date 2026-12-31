import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          GARMIN_API_KEY: "test-api-key",
          INTERVALS_API_KEY: "test-icu",
          INTERVALS_ATHLETE_ID: "i1",
          MCP_PASSWORD: "test-password",
        },
      },
    }),
  ],
});

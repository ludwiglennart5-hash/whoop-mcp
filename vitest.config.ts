import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          WHOOP_CLIENT_ID: "test-client-id",
          WHOOP_CLIENT_SECRET: "test-client-secret",
          OWNER_WHOOP_ID: "1001"
        }
      }
    })
  ]
});

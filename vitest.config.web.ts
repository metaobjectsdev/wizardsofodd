import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // Tests keep Cloudflare's always-pass test site key; only the production
  // build (vite.config.ts) refuses it.
  define: {
    "import.meta.env.VITE_TURNSTILE_SITE_KEY": JSON.stringify("1x00000000000000000000AA"),
  },
  test: {
    name: "web",
    environment: "jsdom",
    include: ["test/web/**/*.test.{ts,tsx}"],
    setupFiles: ["./test/web/setup.ts"],
  },
});

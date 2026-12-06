import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";

const hub = process.env.TAGWERK_HUB_URL ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react(), tailwind()],
  worker: { format: "es" },
  build: { target: "es2023", chunkSizeWarningLimit: 4000, sourcemap: false },
  optimizeDeps: { include: ["canvaskit-wasm", "bwip-js/generic"] },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: hub, changeOrigin: false },
      "/node": { target: hub.replace(/^http/, "ws"), ws: true },
    },
  },
});

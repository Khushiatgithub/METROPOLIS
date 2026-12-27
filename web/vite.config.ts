import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// "demo" builds the online version, where the engine runs in the browser instead of on a server.
export default defineConfig(({ mode }) => {
  const demo = mode === "demo";
  return {
    base: "./",
    plugins: [react()],
    resolve: { alias: { "#backend": file(`src/backend/${demo ? "browser" : "server"}.ts`) } },
    worker: { format: "es" },
    build: { chunkSizeWarningLimit: 900, outDir: demo ? "demo" : "dist", assetsInlineLimit: 0 },
    server: {
      fs: { allow: [file("..")] },
      proxy: { "/api": { target: "http://127.0.0.1:8000", ws: true, changeOrigin: false } },
    },
  };
});

import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";

const frontendDir = path.dirname(fileURLToPath(import.meta.url));

function terminalHtmlRewritePlugin(): Plugin {
  return {
    name: "terminal-html-rewrite",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const rawUrl = req.url ?? "";
        const [pathname, query] = rawUrl.split("?");
        const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
        if (normalized === "/onibus/terminal" || normalized === "/onibus/terminal/parear") {
          req.url = query ? `/onibus-terminal.html?${query}` : "/onibus-terminal.html";
        }
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "");

  return {
    plugins: [react(), terminalHtmlRewritePlugin()],
    build: {
      // Acomoda o chunk isolado e carregado sob demanda da biblioteca vendor `exceljs` (~930 kB).
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        input: {
          main: path.resolve(frontendDir, "index.html"),
          onibusTerminal: path.resolve(frontendDir, "onibus-terminal.html"),
        },
      },
    },
    server: {
      host: "0.0.0.0",
      port: 5173,
      strictPort: true,
      proxy: {
        "/api": {
          target: env.VITE_API_PROXY_TARGET || "http://127.0.0.1:8000",
          changeOrigin: true,
        },
      },
    },
  };
});

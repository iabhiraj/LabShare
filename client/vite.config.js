import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],

  // Dev server: proxy socket/API requests to backend so CORS is not an issue locally
  server: {
    port: 5173,
    // ROOT CAUSE FIX: Vite listens on localhost only by default, so a phone could
    // not even load the page at http://<laptop-ip>:5173. `host: true` = 0.0.0.0.
    host: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4000",
        changeOrigin: true,
      },
      "/socket.io": {
        target: "http://127.0.0.1:4000",
        ws: true,
        changeOrigin: true,
      },
    },
  },

  preview: { host: true, port: 4173 },

  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        // Split vendor bundle for better caching
        manualChunks: {
          vendor: ["react", "react-dom"],
          socket: ["socket.io-client"],
        },
      },
    },
  },
});

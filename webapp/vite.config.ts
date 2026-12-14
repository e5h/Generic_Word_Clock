import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    target: "es2022",
    outDir: "dist",
    assetsInlineLimit: 0,
  },
  worker: {
    format: "es",
  },
  optimizeDeps: {
    exclude: ["openscad-wasm", "luau-web"],
  },
});

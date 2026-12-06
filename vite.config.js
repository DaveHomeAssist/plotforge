import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "dist",
    // The repo is public, but there is no reason to serve maps from the live site.
    sourcemap: false,
  },
});

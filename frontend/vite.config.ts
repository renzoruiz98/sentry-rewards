import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [react(), nodePolyfills({ include: ["buffer", "crypto", "stream", "util"] })],
  // The off-chain package is linked from ../off-chain; share one copy of Mesh.
  resolve: { dedupe: ["@meshsdk/core", "@contracts-library/meshjs"] },
  // Deployment records live in ../deployments.
  server: { fs: { allow: [".."] } },
  // Mesh bundles its WASM serializers; the large chunks are expected.
  build: { target: "es2022", chunkSizeWarningLimit: 4000 },
});

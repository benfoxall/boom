import { defineConfig } from "vite";

// Relative base, so the build works at /boom/ and anywhere else.
export default defineConfig({
  base: "./",
  worker: { format: "es" },
  build: { target: "es2023" },
});

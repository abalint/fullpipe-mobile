/// <reference types="vitest/config" />
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist",
    target: "es2022",
    // game.html = the word layer over a running game (game-overlay.ts)
    rolldownOptions: { input: { index: "index.html", game: "game.html" } },
  },
  test: {
    environment: "happy-dom",
    setupFiles: ["./src/test-setup.ts"],
  },
});

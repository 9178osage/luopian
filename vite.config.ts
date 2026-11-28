import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

// `npm run build:desktop` writes the runtime that Electron starts from
// `dist/desktop`. The default build is the static project page.
export default defineConfig(({ command, isPreview, mode }) => ({
  server: {
    host: "127.0.0.1",
    port: 8080,
    strictPort: true,
    watch: {
      ignored: ["**/vendor/**", "**/.cache/**", "**/screenshots/**"],
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 8081,
    strictPort: true,
  },
  resolve: { tsconfigPaths: true },
  plugins: [
    tailwindcss(),
    tanstackStart(),
    ...(command === "build" || isPreview
      ? [
          nitro({
            ...(mode === "desktop"
              ? {
                  preset: "node-middleware",
                  serveStatic: true,
                  output: {
                    dir: "./dist/desktop",
                    serverDir: "./dist/desktop/server",
                    publicDir: "./dist/desktop/public",
                  },
                }
              : { preset: "vercel" }),
            serverDir: false,
          }),
        ]
      : []),
    viteReact(),
  ],
}));

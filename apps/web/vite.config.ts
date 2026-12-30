import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Writes a Brotli and a gzip copy beside each script and style sheet. The server sends the copy that the browser
 * accepts. Browsers accept Brotli only over HTTPS, so gzip serves the plain address of a home server.
 */
function compressedAssets(): Plugin {
  return {
    name: "tantalar-compressed-assets",
    apply: "build",
    async writeBundle({ dir }) {
      const assets = join(dir!, "assets");
      await Promise.all((await readdir(assets)).filter(name => /\.(?:js|css)$/.test(name)).map(async name => {
        const path = join(assets, name), text = await readFile(path);
        await writeFile(`${path}.br`, await promisify(brotliCompress)(text, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: text.length } }));
        await writeFile(`${path}.gz`, await promisify(gzip)(text, { level: 9 }));
      }));
    },
  };
}

export default defineConfig({
  plugins: [react(), compressedAssets()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // What each page needs is in two files, because a browser asks a server without HTTP/2 for only six files at a time.
          groups: [
            { name: "vendor-hls", test: /node_modules[\\/]hls\.js/, priority: 40 },
            // The icons change with the app, the other packages do not.
            { name: "vendor", test: /node_modules[\\/](?!symbols-react)/, tags: ["$initial"], priority: 30 },
            { name: "app", tags: ["$initial"], priority: 20 },
            { name: "vendor-mantine", test: /node_modules[\\/]@mantine[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: process.env.TANTALAR_API ?? "http://127.0.0.1:8790", changeOrigin: true, ws: true },
    },
  },
});

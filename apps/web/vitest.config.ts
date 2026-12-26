import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/**
 * The symbols-react index re-exports 6,279 icon modules, and every isolated
 * test file would load all of them. Import each used icon from its own module.
 */
const directIcons: Plugin = {
  name: "tantalar-direct-icons",
  enforce: "pre",
  transform(code) {
    if (!code.includes('"symbols-react"')) return null;
    return code.replace(/import \{([^}]*)\} from "symbols-react"/g, (_, names: string) => names.split(",")
      .map(name => name.trim()).filter(Boolean)
      .map(name => name.startsWith("type ")
        ? `import type { ${name.slice(5)} } from "symbols-react"`
        : `import { ${name} } from "symbols-react/src/icons/${name.split(" as ")[0]}"`).join("; "));
  },
};

export default defineConfig({
  plugins: [directIcons, react()],
  resolve: {
    alias: {
      "@tantalar/contracts": r("../../packages/contracts/src/index.ts"),
      "@tantalar/db": r("../../packages/db/src/index.ts"),
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // Longer than the 5 s wait limit in test/setup.ts, so a missing element is named in the failure.
    testTimeout: 15_000,
  },
});

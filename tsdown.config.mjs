import { defineConfig } from "tsdown";
import { readFileSync } from "node:fs";

const PLUGIN_ID = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
).name;

const CLIENT_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
];

function isHostExternal(id) {
  return (
    id.startsWith("node:") ||
    id.startsWith("@deepseek-ai/") ||
    id.startsWith("@modelcontextprotocol/") ||
    id === "zod" ||
    id.startsWith("zod/")
  );
}

export default defineConfig([
  {
    name: `${PLUGIN_ID}/client`,
    entry: { client: "src/client.ts" },
    outDir: "lib",
    format: "cjs",
    platform: "browser",
    inputOptions: {
      platform: "browser",
      resolve: {
        conditionNames: ["browser", "import", "default"],
        mainFields: ["browser", "module", "main"],
      },
    },
    dts: false,
    clean: false,
    deps: {
      neverBundle: (id) => CLIENT_EXTERNALS.includes(id),
      alwaysBundle: (id) => !CLIENT_EXTERNALS.includes(id),
    },
    outputOptions: {
      entryFileNames: "client.js",
      banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
      footer: "return module.exports; } });",
      intro: "var module = { exports: {} }; var exports = module.exports;",
    },
  },
  {
    name: `${PLUGIN_ID}/host-runtime`,
    entry: { "host-runtime": "src/host-runtime.ts" },
    outDir: "lib",
    format: "esm",
    platform: "node",
    target: "node24",
    dts: false,
    clean: false,
    deps: {
      neverBundle: (id) => isHostExternal(id),
      alwaysBundle: (id) => !isHostExternal(id),
    },
    outputOptions: {
      entryFileNames: "host-runtime.js",
    },
  },
]);

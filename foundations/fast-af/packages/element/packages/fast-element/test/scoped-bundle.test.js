// A production bundle of `scoped.js` must keep `scoped/polyfill.js`'s call that maps the
// standard `customElementRegistry` option onto the polyfill (#4329). With the package's
// `sideEffects` set to `false`, bundlers drop that call and keep only the polyfill; the
// browser tests run Vite's dev server from `src` and cannot see it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const scopedEntry = join(packageRoot, "dist/esm/scoped/index.js");

test("a production bundle runs the standard-option mapping with the polyfill (#4329)", async () => {
    const root = mkdtempSync(join(tmpdir(), "fast-element-scoped-bundle-"));
    try {
        const entry = join(root, "entry.js");
        writeFileSync(
            entry,
            `import { ensureScopedRegistrySupport } from ${JSON.stringify(scopedEntry)};\n` +
                "ensureScopedRegistrySupport();\n",
        );
        const result = await build({
            configFile: false,
            logLevel: "silent",
            root,
            build: {
                write: false,
                minify: false,
                rollupOptions: { input: entry },
            },
        });
        const chunks = (Array.isArray(result) ? result[0] : result).output.filter(
            item => item.type === "chunk",
        );
        const polyfill = chunks.find(chunk =>
            chunk.code.includes("CustomElementRegistryPolyfill"),
        );
        const mapping = chunks.find(chunk =>
            chunk.code.includes("__fastAfRegistryOptionMapped"),
        );
        assert.ok(polyfill, "the bundle has a chunk holding the polyfill");
        assert.ok(mapping, "the bundle has a chunk holding the mapping");
        // The detector also imports the mapping, so a chunk holding both would not show the
        // call was kept; they must stay apart and the polyfill's chunk must import it.
        assert.notEqual(
            polyfill,
            mapping,
            "the polyfill and the mapping are separate chunks",
        );
        assert.ok(
            polyfill.imports.includes(mapping.fileName),
            `the polyfill's chunk (${polyfill.fileName}) loads the mapping (${mapping.fileName})`,
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

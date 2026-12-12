import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildStateContracts,
  checkStateContracts,
  formatStateContracts,
} from "./state-contracts.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function withFixture(guides, run) {
  const root = await mkdtemp(path.join(tmpdir(), "violet-state-contracts-"));
  try {
    await writeFile(
      path.join(root, "specimen.config.json"),
      JSON.stringify({ pack: { library: "fixture-elements" } }),
    );
    for (const [relativePath, content] of Object.entries(guides)) {
      const full = path.join(root, "src", relativePath);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, JSON.stringify(content, null, 2));
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("state-contracts generator and drift check", () => {
  it("collects declared state entries sorted by tag and omits stateless guides", async () => {
    await withFixture(
      {
        "z-box/x-zeta.guide.json": {
          tag: "x-zeta",
          state: [{ binds: "view", property: "open", event: "open-change", lifecycle: true, reasons: ["keyboard"] }],
        },
        "a-box/x-alpha.guide.json": {
          tag: "x-alpha",
          state: [{ binds: "control", property: "value", event: "input", also: ["change"], kind: "text" }],
        },
        "m-box/x-muted.guide.json": {
          tag: "x-muted",
          stateless: "Presentation only.",
        },
        "shared.guide.json": {
          rules: [{ id: "shared.rule", text: "Shared rule.", appliesTo: { tags: ["x-alpha"] } }],
        },
      },
      async (root) => {
        const contracts = await buildStateContracts(root);
        assert.equal(contracts.version, 1);
        assert.equal(contracts.library, "fixture-elements");
        assert.deepEqual(Object.keys(contracts.components), ["x-alpha", "x-zeta"]);
        assert.equal(contracts.components["x-alpha"][0].binds, "control");
        assert.equal(contracts.components["x-zeta"][0].lifecycle, true);
      },
    );
  });

  it("rejects duplicate guide tags", async () => {
    await withFixture(
      {
        "a/one.guide.json": { tag: "x-dup", stateless: "One." },
        "b/two.guide.json": { tag: "x-dup", stateless: "Two." },
      },
      async (root) => {
        await assert.rejects(() => buildStateContracts(root), /Duplicate guide tag "x-dup"/);
      },
    );
  });

  it("reports drift when state-contracts.json is missing or hand-edited", async () => {
    await withFixture(
      {
        "field/x-field.guide.json": {
          tag: "x-field",
          state: [{ binds: "control", property: "value", event: "input", kind: "text" }],
        },
      },
      async (root) => {
        const missing = await checkStateContracts(root);
        assert.equal(missing.ok, false);
        assert.equal(missing.missing, true);

        await writeFile(path.join(root, "state-contracts.json"), missing.expected);
        const matched = await checkStateContracts(root);
        assert.equal(matched.ok, true);
        assert.equal(matched.missing, false);

        const edited = JSON.parse(missing.expected);
        edited.components["x-field"][0].event = "change";
        await writeFile(path.join(root, "state-contracts.json"), formatStateContracts(edited));
        const drifted = await checkStateContracts(root);
        assert.equal(drifted.ok, false);
        assert.equal(drifted.missing, false);
      },
    );
  });

  it("matches the committed state-contracts.json of @lushly-dev/violet-elements", async () => {
    const result = await checkStateContracts(packageRoot);
    assert.equal(result.ok, true, "state-contracts.json drifted from src/**/*.guide.json");
    const committed = JSON.parse(await readFile(path.join(packageRoot, "state-contracts.json"), "utf8"));
    assert.equal(committed.version, 1);
    assert.equal(committed.library, "violet-elements");
    assert.equal(Object.keys(committed.components).length, 33);
  });

  it("checks state-contracts.json in build without overwriting it, and generates via state-contracts:build", async () => {
    const pkg = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
    assert.match(
      pkg.scripts.build,
      /\bnode scripts\/state-contracts\.mjs --check\b/,
      "build must validate state-contracts.json with --check so root test:stories cannot silently overwrite drift",
    );
    assert.equal(pkg.scripts["state-contracts:build"], "node scripts/state-contracts.mjs");
  });
});

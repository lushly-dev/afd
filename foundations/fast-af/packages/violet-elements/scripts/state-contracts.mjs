#!/usr/bin/env node
/**
 * Generates `state-contracts.json` at the root of `@lushly-dev/violet-elements` from the
 * component guide files (`src/**\/*.guide.json`), keeping declared `state` entries only with
 * sorted component keys.
 *
 * `node scripts/state-contracts.mjs` writes `state-contracts.json`.
 * `node scripts/state-contracts.mjs --check` exits 1 when the committed file differs from what
 * the guides give.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const asciiOrder = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

async function listGuideFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listGuideFiles(full)));
    else if (entry.name.endsWith(".guide.json")) files.push(full);
  }
  return files.sort(asciiOrder);
}

/** Builds the `{ version, library, components }` state contracts object from a package root. */
export async function buildStateContracts(root) {
  const config = JSON.parse(await readFile(join(root, "specimen.config.json"), "utf8"));
  const library = config.pack?.library;
  if (typeof library !== "string" || library.length === 0) {
    throw new Error("specimen.config.json must declare pack.library");
  }
  const files = await listGuideFiles(join(root, "src"));
  const byTag = new Map();
  for (const file of files) {
    const guide = JSON.parse(await readFile(file, "utf8"));
    if (guide.tag === undefined && Array.isArray(guide.rules)) continue;
    if (typeof guide.tag !== "string" || guide.tag.length === 0) {
      throw new Error(`${file}: missing guide tag`);
    }
    if (byTag.has(guide.tag)) {
      throw new Error(`Duplicate guide tag "${guide.tag}" in ${file}`);
    }
    byTag.set(guide.tag, guide);
  }
  const components = {};
  for (const tag of [...byTag.keys()].sort(asciiOrder)) {
    const { state } = byTag.get(tag);
    if (Array.isArray(state) && state.length > 0) {
      components[tag] = state;
    }
  }
  return {
    version: 1,
    library,
    components,
  };
}

/** Formats a state contracts document deterministically with 2-space indentation and trailing LF. */
export function formatStateContracts(contracts) {
  return `${JSON.stringify(contracts, null, 2)}\n`;
}

/** Compares `state-contracts.json` on disk against the guides under `root`. */
export async function checkStateContracts(root) {
  const expected = formatStateContracts(await buildStateContracts(root));
  const target = join(root, "state-contracts.json");
  const committed = await readFile(target, "utf8").catch((error) => {
    if (error && error.code === "ENOENT") return null;
    throw error;
  });
  return {
    ok: committed === expected,
    missing: committed === null,
    target,
    expected,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, "..");
  if (process.argv.includes("--check")) {
    const result = await checkStateContracts(root);
    if (!result.ok) {
      const reason = result.missing ? "is missing" : "differs from the guides";
      console.error(
        `state-contracts.json ${reason}; run \`pnpm state-contracts:build\` (or \`node scripts/state-contracts.mjs\`) and commit it.`,
      );
      process.exitCode = 1;
    }
  } else {
    const contracts = await buildStateContracts(root);
    const text = formatStateContracts(contracts);
    const target = join(root, "state-contracts.json");
    await writeFile(target, text);
    console.log(
      `state-contracts: wrote ${Object.keys(contracts.components).length} components to state-contracts.json`,
    );
  }
}

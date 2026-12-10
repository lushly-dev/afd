import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const manifestPath = resolve(process.cwd(), "custom-elements.json");
const specimenEventsManifestPath = resolve(process.cwd(), "specimen/custom-elements-events.json");

function sortByName(items = []) {
  return [...items].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
}

function normalizeClassDeclaration(declaration, tagName) {
  return {
    ...declaration,
    ...(declaration.customElement && tagName ? { tagName } : {}),
    cssParts: sortByName(declaration.cssParts),
    slots: sortByName(declaration.slots),
    members: sortByName(declaration.members),
  };
}

async function normalizeModule(moduleEntry) {
  let tagName;

  try {
    const source = await readFile(resolve(process.cwd(), moduleEntry.path), "utf8");
    tagName = source.match(/name:\s*["']([^"']+)["']/)?.[1];
  } catch {
    // Generated or declaration-only modules do not necessarily have source files.
  }

  const declarations = (moduleEntry.declarations ?? []).map((declaration) => {
    if (declaration.kind === "class") {
      return normalizeClassDeclaration(declaration, tagName);
    }

    return declaration;
  });

  return {
    ...moduleEntry,
    declarations: sortByName(declarations),
    exports: sortByName(moduleEntry.exports),
  };
}

const manifest = JSON.parse(await readFile(manifestPath, "utf8"));

const normalized = {
  ...manifest,
  modules: (await Promise.all([...(manifest.modules ?? [])].map(normalizeModule)))
    .sort((a, b) => (a.path ?? "").localeCompare(b.path ?? "")),
};

await writeFile(manifestPath, `${JSON.stringify(normalized, null, 2)}\n`);

// Specimen's story runtime only reads `modules[].declarations[].{ tagName, events: [{ name }] }`
// (last declaration per tagName wins). Project that slice so every story frame does not parse
// the full 1.5 MB custom-elements.json.
const eventsByTag = new Map();
for (const moduleEntry of normalized.modules) {
  for (const declaration of moduleEntry.declarations ?? []) {
    if (typeof declaration.tagName !== "string" || !declaration.tagName) continue;
    const events = (declaration.events ?? [])
      .filter((event) => typeof event?.name === "string" && event.name)
      .map((event) => ({ name: event.name }));
    eventsByTag.set(declaration.tagName, events);
  }
}

const specimenEventsManifest = {
  modules: [
    {
      declarations: [...eventsByTag.entries()]
        .filter(([, events]) => events.length > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([tagName, events]) => ({ tagName, events })),
    },
  ],
};

await writeFile(specimenEventsManifestPath, `${JSON.stringify(specimenEventsManifest, null, 2)}\n`);

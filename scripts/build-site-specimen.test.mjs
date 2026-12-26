import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Bundling needs built packages and esbuild, so this reads the sources instead: what
// build-site-specimen.mjs would refuse to bundle fails here, in the change that causes it.
const scripts = dirname(fileURLToPath(import.meta.url));
const commands = join(scripts, '../integrations/specimen-afd/src');
const shim = join(scripts, 'site-specimen-shim.mjs');

/** The modules `source` loads, each with the names it takes. Type-only statements load nothing. */
function loads(source) {
	const statement = /^(?:import|export)\s+(?!type\b)(?:([^;'"]*?)\s+from\s+)?['"]([^'"]+)['"]/gmu;
	return [...source.matchAll(statement)].map(([, clause = '', from]) => ({
		from,
		names: (/\{([^}]*)\}/u.exec(clause)?.[1] ?? '')
			.split(',')
			.map((name) => name.trim())
			.filter((name) => name && !name.startsWith('type '))
			.map((name) => name.split(/\s+as\s+/u)[0]),
	}));
}

/** The packages and Node modules `file` reaches, through every module it loads. */
function reaches(file, seen = new Set()) {
	if (seen.has(file)) return [];
	seen.add(file);
	return loads(readFileSync(file, 'utf8')).flatMap(({ from }) => {
		if (!from.startsWith('.')) return [from];
		const built = resolve(dirname(file), from);
		const source = built.replace(/([\\/])dist([\\/])/u, '$1src$2').replace(/\.js$/u, '.ts');
		assert.ok(existsSync(source), `${file} loads ${from}, which has no source at ${source}`);
		return reaches(source, seen);
	});
}

test('the shim exports every name the Specimen commands import from the main entry', () => {
	const imports = readdirSync(commands, { recursive: true })
		.filter((file) => /(?<!\.test)\.ts$/u.test(file))
		.flatMap((file) => loads(readFileSync(join(commands, file), 'utf8')))
		.filter(({ from }) => from.startsWith('@lushly-dev/specimen'));
	assert.deepEqual(
		[...new Set(imports.map(({ from }) => from))].sort(),
		['@lushly-dev/specimen', '@lushly-dev/specimen/schema'],
		'build-site-specimen.mjs has an alias for these entries only; add one for any other'
	);
	const wanted = imports
		.filter(({ from }) => from === '@lushly-dev/specimen')
		.flatMap(({ names }) => names);
	assert.ok(wanted.includes('diffCaptures'), 'the scan found what the commands import');

	const source = readFileSync(shim, 'utf8');
	const declared = [...source.matchAll(/^export\s+(?:const|(?:async\s+)?function)\s+(\w+)/gmu)];
	const passedOn = [...source.matchAll(/^export\s+\{([^}]*)\}/gmu)].flatMap(([, names]) =>
		names.split(',').map((name) => name.trim())
	);
	const exported = new Set([...declared.map(([, name]) => name), ...passedOn]);
	assert.deepEqual(
		wanted.filter((name) => !exported.has(name)),
		[],
		'add these to scripts/site-specimen-shim.mjs, or the site bundle cannot be built'
	);
});

test('nothing the bundle takes from Specimen needs Node', () => {
	const schema = join(scripts, '../foundations/specimen/src/schema.ts');
	const reached = new Set([...reaches(shim), ...reaches(schema)]);
	assert.deepEqual([...reached], ['zod']);
});

test('the page puts every command of the committed bundle in one group', async () => {
	const { createSpecimenCommands } = await import('../site/js/vendor/specimen.js');
	const { GROUPS } = await import('../site/js/specimen-commands.js');
	const bundled = createSpecimenCommands({}).map(({ name }) => name);
	const grouped = GROUPS.flatMap(([, lines]) => Object.keys(lines));
	assert.deepEqual(grouped.toSorted(), bundled.toSorted(), 'edit site/js/specimen-commands.js');
	const page = readFileSync(join(scripts, '../site/specimen/index.html'), 'utf8');
	const counts = [...page.matchAll(/\bdata-command-count\b[^>]*>([^<]*)</gu)].map(([, count]) =>
		Number(count)
	);
	assert.ok(counts.length > 0);
	assert.deepEqual(
		[...new Set(counts)],
		[bundled.length],
		'the page shows this count before its script runs'
	);
});

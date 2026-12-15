import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as violet from '../site/js/vendor/violet.js';
import {
	call,
	commandCount,
	inputSchema,
	listCommands,
	onCommand,
	read,
	snapshot,
	start,
} from '../site/js/violet-runtime.js';
import { LEDGER_DARK } from '../site/js/violet-seed.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadLegacyDottedNames() {
	const source = readFileSync(
		join(REPO_ROOT, 'integrations/violet-afd/src/commands/legacy-names.ts'),
		'utf8'
	);
	const block = source.match(/LEGACY_COMMAND_NAMES[\s\S]*?Object\.freeze\(\{([\s\S]*?)\}\)/);
	assert.ok(block, 'could not locate LEGACY_COMMAND_NAMES in legacy-names.ts');
	const names = [...block[1].matchAll(/'([a-z]+\.[a-z]+)':\s*'violet-/g)].map((match) => match[1]);
	assert.ok(names.length >= 40, `expected at least 40 dotted legacy names, found ${names.length}`);
	return names;
}

const LEGACY_DOTTED_NAMES = loadLegacyDottedNames();

const VIOLET_SITE_FILES = [
	'site/js/violet-runtime.js',
	'site/js/violet-seed.js',
	'site/js/violet-dev.js',
	'site/js/violet-page.js',
	'site/js/violet-terminal.js',
	'site/violet/index.html',
	'site/design/violet/index.html',
];

function extractCommandCalls(source) {
	const found = [];
	const patterns = [
		/\b(?:read|write|tool)\(\s*'([^']+)'/g,
		/\bregistry\.execute\(\s*'([^']+)'/g,
		/\bviolet\s+(?:--json\s+)?call\s+([a-z0-9._-]+)/g,
		/"name":\s*"([a-z0-9._-]+)"/g,
	];
	for (const pattern of patterns) {
		for (const match of source.matchAll(pattern)) found.push(match[1]);
	}
	return found;
}

test('committed site/js/vendor/violet.js registers only canonical violet-* commands (#4305)', () => {
	const commands = listCommands();
	assert.ok(commands.length > 0, 'registry must expose Violet commands');
	assert.equal(commandCount, commands.length);
	const nonCanonical = commands
		.map((command) => command.name)
		.filter((name) => !name.startsWith('violet-'));
	assert.deepEqual(
		nonCanonical,
		[],
		`expected only violet-* commands in the committed bundle, got: ${nonCanonical.join(', ')}`
	);
	assert.equal(typeof violet.safeCssColor, 'function');
	assert.equal(violet.safeCssColor('#0B6E4F'), '#0B6E4F');
	assert.equal(violet.safeCssColor('url(https://example.com/x.png)'), null);
});

test('site violet runtime seeds, snapshots and runs playground commands without COMMAND_RENAMED warnings (#4305)', async () => {
	const observed = [];
	const executed = [];
	const stop = onCommand((entry) => observed.push(entry));
	const originalExecute = violet.registry.execute.bind(violet.registry);
	violet.registry.execute = async (name, input, context) => {
		const result = await originalExecute(name, input, context);
		executed.push({ name, warnings: result.warnings ?? [] });
		return result;
	};
	try {
		const seeded = await start();
		assert.equal(seeded.success, true, `seedTree failed: ${JSON.stringify(seeded)}`);

		const snap = await snapshot();
		assert.deepEqual(
			snap.nodes.map((node) => node.id),
			['base', 'atlas', 'atlas-dark', 'atlas-touch', 'ledger']
		);
		assert.equal(snap.byId.ledger.failures.length, 1);
		assert.deepEqual(snap.byId['atlas-touch'].removed, ['button.hover']);

		const checks = [
			['violet-token-resolve', { nodeId: 'atlas-dark' }, true],
			['violet-token-lineage', { nodeId: 'atlas', tokenId: 'font.size' }, true],
			[
				'violet-token-override',
				{ nodeId: 'atlas-dark', tokenId: 'color.accent', value: '#000000' },
				false,
			],
			['violet-analyze-violations', {}, true],
			[
				'violet-change-impact',
				{ nodeId: 'base', changes: [{ type: 'override', tokenId: 'font.size', value: '17px' }] },
				true,
			],
			[
				'violet-node-export',
				{ nodeId: 'atlas-dark', format: 'css', selector: '[data-theme="atlas-dark"]' },
				true,
			],
			['violet-token-compare', { nodeIds: ['atlas', 'atlas-dark'] }, true],
			[
				'violet-token-override',
				{ nodeId: 'atlas', tokenId: 'color.brand', value: '#1144CC' },
				true,
			],
			['violet-token-reset', { nodeId: 'atlas', tokenId: 'color.brand' }, true],
			['violet-node-create', { name: 'ledger-dark', type: 'theme', parentId: 'ledger' }, true],
			...LEDGER_DARK.map(([tokenId, value]) => [
				'violet-token-override',
				{ nodeId: 'ledger-dark', tokenId, value },
				true,
			]),
			['violet-constraint-validate', { nodeId: 'ledger-dark' }, true],
		];

		for (const [name, input, expectedSuccess] of checks) {
			const result = await call(name, input);
			assert.equal(
				result.success,
				expectedSuccess,
				`${name} returned unexpected success: ${JSON.stringify(result)}`
			);
		}

		// Verify violet-change-impact apply steps use canonical names too.
		const impact = await read('violet-change-impact', {
			nodeId: 'base',
			changes: [{ type: 'override', tokenId: 'font.size', value: '17px' }],
		});
		assert.equal(impact.success, true);
		assert.ok(impact.data.apply.length > 0);
		for (const step of impact.data.apply) {
			assert.match(step.command, /^violet-/, `expected canonical apply step, got ${step.command}`);
		}

		assert.ok(
			inputSchema('violet-token-override'),
			'inputSchema must resolve canonical command names'
		);
		assert.equal(observed.length, checks.length);
		assert.ok(executed.length > checks.length, 'must observe seedTree and snapshot calls too');
		const renamedCalls = executed
			.map(({ name, warnings }) => ({
				name,
				renamed: warnings.filter((warning) => warning.code === 'COMMAND_RENAMED'),
			}))
			.filter(({ renamed }) => renamed.length > 0);
		assert.deepEqual(
			renamedCalls,
			[],
			`unexpected COMMAND_RENAMED warnings: ${JSON.stringify(renamedCalls)}`
		);
	} finally {
		violet.registry.execute = originalExecute;
		stop();
	}
});

test('Violet site scripts and pages use only canonical command names and match the bundle count (#4305)', () => {
	const registered = new Set(listCommands().map((command) => command.name));
	const problems = [];

	for (const rel of VIOLET_SITE_FILES) {
		const source = readFileSync(join(REPO_ROOT, rel), 'utf8');

		for (const legacy of LEGACY_DOTTED_NAMES) {
			if (source.includes(legacy)) {
				problems.push(`${rel} still references legacy command name "${legacy}"`);
			}
		}

		for (const called of extractCommandCalls(source)) {
			if (!registered.has(called)) {
				problems.push(
					`${rel} calls "${called}", which is not a canonical command in the committed bundle`
				);
			}
		}
	}

	// Host-only CLI commands mentioned in page prose must use their canonical violet-system-* names.
	for (const rel of ['site/violet/index.html', 'site/design/violet/index.html']) {
		const html = readFileSync(join(REPO_ROOT, rel), 'utf8');
		if (/<code>(?:validate|doctor)<\/code>/.test(html)) {
			problems.push(
				`${rel} still names legacy host commands validate/doctor instead of violet-system-*`
			);
		}
	}

	// Static data-command-count fallbacks in site/violet/index.html must match the committed bundle.
	const devHtml = readFileSync(join(REPO_ROOT, 'site/violet/index.html'), 'utf8');
	const counts = [...devHtml.matchAll(/<span\s+data-command-count>([^<]+)<\/span>/g)].map((match) =>
		match[1].trim()
	);
	assert.ok(counts.length > 0, 'site/violet/index.html must contain data-command-count elements');
	for (const count of counts) {
		if (count !== String(commandCount)) {
			problems.push(
				`site/violet/index.html has static data-command-count="${count}", expected "${commandCount}"`
			);
		}
	}

	assert.deepEqual(problems, [], problems.join('\n'));
});

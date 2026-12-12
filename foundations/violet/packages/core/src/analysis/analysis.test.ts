/**
 * Analysis with no command registry or AFD envelope: a caller bound to one branch sees only that
 * branch, whatever root or baseline it names.
 */
import { describe, expect, it } from 'vitest';
import { createMemoryDatabase } from '../db/memory.js';
import { TokenDomainError } from '../tokens.js';
import { ConstraintSchema } from '../types/constraint.js';
import { NodeSchema } from '../types/node.js';
import type { OperationRecord } from '../types/operation.js';
import {
	type ChangeImpactReport,
	NodeNotFoundError,
	UNRESOLVED_REFERENCE_TEXT,
	analyzeCompliance,
	analyzeDeviations,
	analyzeHealth,
	analyzeTokenMatrix,
	analyzeTrends,
	analyzeViolations,
	checkInterface,
	computeTokenMatrix,
	countTokenMatrix,
	nodeViolations,
	parseAuditTime,
	recordCheckSnapshot,
	resolveBoundSubtree,
	resolveNodeTokens,
	scopeImpactReport,
} from './index.js';

const NOW = '2026-10-29T00:00:00.000Z';

/** base, with two branches: product-a (and its child a-dark) and product-b */
async function branches() {
	const db = createMemoryDatabase();
	let sequence = 0;
	const node = (id: string, parentId: string | null) =>
		db.createNode(
			NodeSchema.parse({
				id,
				name: id,
				parentId,
				type: parentId ? 'theme' : 'root',
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
	const op = (nodeId: string, type: OperationRecord['type'], tokenId: string, value: string) => {
		sequence++;
		return db.addOperation({
			id: `op-${sequence}`,
			nodeId,
			sequence,
			type,
			tokenId,
			value: JSON.stringify(value),
			metadata: type === 'add' ? JSON.stringify({ category: 'color' }) : null,
			fromNode: null,
			asTokenId: null,
			toAncestor: null,
			reason: null,
			author: 'analysis-test',
			createdAt: NOW,
		});
	};
	await node('base', null);
	await node('product-a', 'base');
	await node('a-dark', 'product-a');
	await node('product-b', 'base');
	await op('base', 'add', 'color.surface', '#ffffff');
	await op('product-a', 'override', 'color.surface', '#eeeeee');
	await op('product-b', 'override', 'color.surface', '#dddddd');
	return db;
}

/** Adds an operation after the fixture's own, numbered from 100 */
let extra = 100;
function addOp(
	db: Awaited<ReturnType<typeof branches>>,
	nodeId: string,
	fields: Partial<OperationRecord> & Pick<OperationRecord, 'type' | 'tokenId'>,
) {
	extra++;
	return db.addOperation({
		id: `op-${extra}`,
		nodeId,
		sequence: extra,
		value: null,
		metadata: null,
		fromNode: null,
		asTokenId: null,
		toAncestor: null,
		reason: null,
		author: 'analysis-test',
		createdAt: NOW,
		...fields,
	});
}

/** product-b owns brand.mark; a root key copied it into product-a */
async function borrowed() {
	const db = await branches();
	await addOp(db, 'product-b', {
		type: 'add',
		tokenId: 'brand.mark',
		value: JSON.stringify('#123456'),
		metadata: JSON.stringify({ category: 'color', owner: 'team-b' }),
	});
	await addOp(db, 'product-a', { type: 'copy', tokenId: 'brand.mark', fromNode: 'product-b' });
	await addOp(db, 'product-a', {
		type: 'add',
		tokenId: 'color.broken',
		value: JSON.stringify('{color.missing}'),
		metadata: JSON.stringify({ category: 'color' }),
	});
	return db;
}

async function refusal(run: Promise<unknown>): Promise<NodeNotFoundError> {
	const error = await run.then(
		() => null,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(NodeNotFoundError);
	return error as NodeNotFoundError;
}

describe('violet-core/analysis', () => {
	it('reads a store a host defines as a getter, and counts days left from its clock (#4459, #4228)', async () => {
		const db = await branches();
		await db.updateNode('product-b', { status: 'deprecated', sunsetAt: '2026-11-08' });
		// A spread copies neither a class getter nor anything behind its private fields
		class HostScope {
			readonly #db = db;
			get db() {
				return this.#db;
			}
		}
		const health = await analyzeHealth(
			new HostScope(),
			{ includeViolations: false },
			{ now: Date.parse(NOW) },
		);
		expect(health.nodes.map((node) => node.id).sort()).toEqual([
			'a-dark',
			'base',
			'product-a',
			'product-b',
		]);
		expect(health.nodes.find((node) => node.id === 'product-b')?.deprecation?.daysLeft).toBe(10);
	});

	it('reports every tree to an unbound caller', async () => {
		const db = await branches();
		const health = await analyzeHealth({ db }, { includeViolations: false });
		expect(health.nodes.map((node) => node.id).sort()).toEqual([
			'a-dark',
			'base',
			'product-a',
			'product-b',
		]);
		const violations = await analyzeViolations({ db });
		expect(violations.checked).toBe(4);
		expect(violations.summary.total).toBe(0);
	});

	it('confines a bound caller to its branch, defaulting the root to the bound node', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const health = await analyzeHealth({ db, bound }, { includeViolations: false });
		expect(health.nodes.map((node) => node.id).sort()).toEqual(['a-dark', 'product-a']);
		expect((await analyzeViolations({ db, bound })).checked).toBe(2);
	});

	it('refuses a root, baseline or node outside the bound branch as if it did not exist', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');

		const root = await refusal(analyzeHealth({ db, bound }, { rootId: 'product-b' }));
		expect(root).toMatchObject({ nodeId: 'product-b', message: "Node 'product-b' not found" });
		expect(root.reference).toBeUndefined();

		expect((await refusal(analyzeViolations({ db, bound }, { rootId: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		expect((await refusal(analyzeHealth({ db, bound }, { baseline: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		expect((await refusal(analyzeHealth({ db, bound }, { baseline: 'base' }))).nodeId).toBe('base');
		expect(
			(await refusal(nodeViolations({ db, bound }, { id: 'product-b' }, undefined))).nodeId,
		).toBe('product-b');
	});

	it('names a missing baseline as the baseline', async () => {
		const db = await branches();
		const missing = await refusal(analyzeHealth({ db }, { baseline: 'gone' }));
		expect(missing).toMatchObject({
			nodeId: 'gone',
			reference: 'baseline',
			message: "Baseline node 'gone' not found",
		});
		expect((await refusal(analyzeViolations({ db }, { rootId: 'gone' }))).nodeId).toBe('gone');
	});

	it('lets a bound caller measure drift against a node in its branch', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const health = await analyzeHealth(
			{ db, bound },
			{ baseline: 'product-a', includeViolations: false },
		);
		expect(health.baseline).toBe('product-a');
	});
	it('resolves, compares and checks only inside the bound branch', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'product-a');
		const scope = { db, bound };

		expect((await refusal(resolveNodeTokens(scope, { nodeId: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		const own = await resolveNodeTokens(scope, { nodeId: 'a-dark' });
		expect(own.tokens.map((token) => [token.id, token.resolvedValue])).toEqual([
			['color.surface', '#eeeeee'],
		]);

		expect((await refusal(analyzeDeviations(scope, { nodeId: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		expect(
			(await refusal(analyzeDeviations(scope, { nodeId: 'a-dark', fromAncestor: 'base' }))).nodeId,
		).toBe('base');
		expect(
			(await refusal(analyzeDeviations(scope, { nodeId: 'a-dark', fromAncestor: '' }))).nodeId,
		).toBe('');
		const deviations = await analyzeDeviations(scope, { nodeId: 'product-a' });
		expect(deviations).toMatchObject({ comparedTo: 'product-a', totalDeviations: 0 });

		const contract = { contractVersion: 4, tokens: { 'color.surface': { type: 'color' } } };
		expect(
			(await refusal(checkInterface(scope, { interface: contract, nodes: ['product-b'] }))).nodeId,
		).toBe('product-b');
		const checked = await checkInterface(scope, { interface: contract });
		expect(checked.nodes).toEqual(['a-dark', 'product-a']);
		expect(checked.complete).toBe(true);
	});

	it("gives a page's key only ids and values", async () => {
		const db = await branches();
		const page = await resolveNodeTokens({ db }, { nodeId: 'product-a' }, { themeOnly: true });
		expect(page).toEqual({
			nodeId: 'product-a',
			tokens: [
				{
					id: 'color.surface',
					value: '#eeeeee',
					resolvedValue: '#eeeeee',
					finalValue: '#eeeeee',
					resolvedAt: 'product-a',
				},
			],
			total: 1,
		});
		const full = await resolveNodeTokens({ db }, { nodeId: 'product-a' });
		expect(full.ancestryChain).toEqual(['base']);
	});
	it('withholds another branch from a bound caller: owner, source and lineage', async () => {
		const db = await borrowed();
		const mark = (tokens: { id: string }[]) => tokens.find((token) => token.id === 'brand.mark');

		const unbound = mark(
			(await resolveNodeTokens({ db }, { nodeId: 'product-a', includeLineage: true })).tokens,
		);
		expect(unbound).toMatchObject({ resolvedValue: '#123456', metadata: { owner: 'team-b' } });
		expect(JSON.stringify(unbound)).toContain('product-b');

		const bound = await resolveBoundSubtree(db, 'product-a');
		for (const includeLineage of [false, true]) {
			const seen = mark(
				(await resolveNodeTokens({ db, bound }, { nodeId: 'product-a', includeLineage })).tokens,
			) as Record<string, unknown> & { metadata: Record<string, unknown> };
			expect(seen.resolvedValue).toBe('#123456');
			expect(seen.metadata.owner).toBeUndefined();
			expect(JSON.stringify(seen)).not.toContain('product-b');
			if (includeLineage) {
				expect(seen.operationHistory).toContainEqual(
					expect.objectContaining({ outsideScope: true }),
				);
			} else {
				expect(seen.operationHistory).toBeUndefined();
			}
		}
	});

	it("withholds another branch's owner however many copies carried it (#4408)", async () => {
		const db = await borrowed();
		// A second hop inside the bound branch: a-dark copies product-a's copy, so a-dark's own
		// history names only product-a, which the caller may see
		await addOp(db, 'a-dark', {
			type: 'copy',
			tokenId: 'brand.mark',
			fromNode: 'product-a',
			asTokenId: 'brand.mark.dark',
		});
		const unbound = await resolveNodeTokens({ db }, { nodeId: 'a-dark' });
		expect(unbound.tokens.find((token) => token.id === 'brand.mark.dark')).toMatchObject({
			metadata: { owner: 'team-b' },
		});

		const bound = await resolveBoundSubtree(db, 'product-a');
		for (const includeLineage of [false, true]) {
			const seen = await resolveNodeTokens({ db, bound }, { nodeId: 'a-dark', includeLineage });
			const hop = seen.tokens.find((token) => token.id === 'brand.mark.dark');
			expect(hop).toMatchObject({ resolvedValue: '#123456', resolvedAt: 'a-dark' });
			expect(hop?.metadata).toMatchObject({ category: 'color' });
			expect(JSON.stringify(seen)).not.toContain('team-b');
			expect(JSON.stringify(seen)).not.toContain('product-b');
		}
	});

	it('withholds a reference another branch wrote when it does not resolve here, however it arrived (#3929)', async () => {
		const db = await branches();
		await addOp(db, 'product-b', {
			type: 'add',
			tokenId: 'color.b.secret',
			value: JSON.stringify('#abcdef'),
			metadata: JSON.stringify({ category: 'color' }),
		});
		await addOp(db, 'product-b', {
			type: 'add',
			tokenId: 'color.b.alias',
			value: JSON.stringify({ ref: 'color.b.secret' }),
			metadata: JSON.stringify({ category: 'color' }),
		});
		await addOp(db, 'product-a', {
			type: 'copy',
			tokenId: 'color.b.alias',
			fromNode: 'product-b',
			asTokenId: 'color.a.alias',
		});
		// Two hops: a-dark copies product-a's copy, whose history names only product-a
		await addOp(db, 'a-dark', {
			type: 'copy',
			tokenId: 'color.a.alias',
			fromNode: 'product-a',
			asTokenId: 'color.a.alias.dark',
		});
		// product-a's own token pointing at the copy: its text is the caller's, its error's path is not
		await addOp(db, 'product-a', {
			type: 'add',
			tokenId: 'color.a.points',
			value: JSON.stringify('{color.a.alias}'),
			metadata: JSON.stringify({ category: 'color' }),
		});
		// product-a's own broken reference keeps its full error
		await addOp(db, 'product-a', {
			type: 'add',
			tokenId: 'color.a.own',
			value: JSON.stringify('{color.a.missing}'),
			metadata: JSON.stringify({ category: 'color' }),
		});

		const unbound = await resolveNodeTokens({ db }, { nodeId: 'a-dark' });
		expect(JSON.stringify(unbound)).toContain('color.b.secret');

		const bound = await resolveBoundSubtree(db, 'product-a');
		for (const nodeId of ['product-a', 'a-dark']) {
			for (const includeLineage of [false, true]) {
				const seen = await resolveNodeTokens({ db, bound }, { nodeId, includeLineage });
				expect(JSON.stringify(seen)).not.toContain('color.b.secret');
				const byId = new Map(seen.tokens.map((token) => [token.id, token]));
				const copied = byId.get(nodeId === 'a-dark' ? 'color.a.alias.dark' : 'color.a.alias');
				expect(copied).toMatchObject({
					value: { unresolvedReference: true },
					finalValue: { unresolvedReference: true },
					resolvedValue: '[unresolved reference]',
					referenceError: { code: 'TOKEN_REFERENCE_NOT_FOUND' },
				});
				expect(copied).not.toHaveProperty('aliasOf');
				expect(byId.get('color.a.points')).toMatchObject({
					value: '{color.a.alias}',
					aliasOf: 'color.a.alias',
					referenceError: { path: ['color.a.points'] },
				});
				expect(byId.get('color.a.own')?.referenceError?.path).toEqual([
					'color.a.own',
					'color.a.missing',
				]);
			}
		}
	});

	/** product-b's composite, with a contrast target and a reason, copied twice into product-a's branch */
	async function copiedComposite() {
		const db = await branches();
		// product-a's own broken alias, resolved before the copy: its memoized error names only
		// product-a's tokens, and the copied composite fails with that same error
		await addOp(db, 'product-a', {
			type: 'add',
			tokenId: 'color.a.broken',
			value: JSON.stringify('{color.a.nothing}'),
			metadata: JSON.stringify({ category: 'color' }),
		});
		await addOp(db, 'product-b', {
			type: 'add',
			tokenId: 'color.b.secret',
			value: JSON.stringify('#abcdef'),
			metadata: JSON.stringify({ category: 'color' }),
		});
		await addOp(db, 'product-b', {
			type: 'add',
			tokenId: 'shadow.b.mix',
			value: JSON.stringify({ first: '{color.a.broken}', second: '{color.b.secret}' }),
			metadata: JSON.stringify({
				category: 'shadow',
				constraint: { type: 'color', contrastAgainst: 'color.b.hidden-target' },
			}),
			reason: 'asked for by team-b',
		});
		await addOp(db, 'product-a', { type: 'copy', tokenId: 'shadow.b.mix', fromNode: 'product-b' });
		await addOp(db, 'a-dark', {
			type: 'copy',
			tokenId: 'shadow.b.mix',
			fromNode: 'product-a',
			asTokenId: 'shadow.a.mix',
		});
		return db;
	}

	/** What a bound caller and a root caller read of product-a and a-dark */
	async function readCopiedComposite() {
		const db = await copiedComposite();
		const unbound = JSON.stringify(await resolveNodeTokens({ db }, { nodeId: 'a-dark' }));
		const bound = await resolveBoundSubtree(db, 'product-a');
		const seen = [];
		for (const nodeId of ['product-a', 'a-dark']) {
			const tokens = await resolveNodeTokens({ db, bound }, { nodeId, includeLineage: true });
			seen.push(tokens.tokens.find((token) => token.id.endsWith('.mix')));
		}
		return { unbound, seen };
	}

	it('withholds a copied composite whose memoized error names only the branch (#3929)', async () => {
		const { unbound, seen } = await readCopiedComposite();
		expect(unbound).toContain('color.b.secret');
		for (const mix of seen) {
			expect(JSON.stringify(mix)).not.toContain('color.b.secret');
			expect(mix).toMatchObject({ value: { unresolvedReference: true } });
		}
	});

	it('withholds a contrast target another branch wrote, however many copies carried it (#4408)', async () => {
		const { unbound, seen } = await readCopiedComposite();
		expect(unbound).toContain('color.b.hidden-target');
		for (const mix of seen) {
			expect(JSON.stringify(mix)).not.toContain('color.b.hidden-target');
			expect(mix).toMatchObject({
				metadata: { category: 'shadow', constraint: { type: 'color' } },
			});
		}
	});

	it('withholds a reason another branch wrote with a copied value', async () => {
		const { unbound, seen } = await readCopiedComposite();
		expect(unbound).toContain('team-b');
		for (const mix of seen) {
			expect(mix).toBeDefined();
			expect(JSON.stringify(mix)).not.toContain('team-b');
		}
	});

	it("checks a copied value's own reason for a bound caller, as for an unbound one", async () => {
		const db = await branches();
		await db.setConstraints('base', [
			ConstraintSchema.parse({
				id: 'space-ramp',
				name: 'Spacing ramp',
				applyTo: 'space.*',
				severity: 'error',
				config: { type: 'ramp', ramp: 'ref.space.*', requireOffRampReason: true },
			}),
		]);
		await addOp(db, 'base', {
			type: 'add',
			tokenId: 'ref.space.4',
			value: JSON.stringify('4px'),
			metadata: JSON.stringify({ category: 'spacing' }),
		});
		// Off the ramp, with a reason, written in product-b and copied into product-a
		await addOp(db, 'product-b', {
			type: 'add',
			tokenId: 'space.b.odd',
			value: JSON.stringify('7px'),
			metadata: JSON.stringify({ category: 'spacing' }),
			reason: 'optical alignment',
		});
		await addOp(db, 'product-a', { type: 'copy', tokenId: 'space.b.odd', fromNode: 'product-b' });

		const bound = await resolveBoundSubtree(db, 'product-a');
		const unbound = await analyzeCompliance({ db }, { nodeId: 'product-a' });
		const seen = await analyzeCompliance({ db, bound }, { nodeId: 'product-a' });
		expect(seen.score).toBe(unbound.score);
		expect(seen.issues).toEqual([]);
		// The reason itself is still withheld from what the bound caller reads
		const resolved = await resolveNodeTokens({ db, bound }, { nodeId: 'product-a' });
		expect(resolved.tokens.find((token) => token.id === 'space.b.odd')).not.toHaveProperty(
			'reason',
		);
	});

	it("leaves broken references out of a page's view, bound or not", async () => {
		const db = await borrowed();
		const full = await resolveNodeTokens({ db }, { nodeId: 'product-a' });
		expect(full.tokens.find((token) => token.id === 'color.broken')?.referenceError).toBeDefined();

		const bound = await resolveBoundSubtree(db, 'product-a');
		for (const scope of [{ db }, { db, bound }]) {
			const page = await resolveNodeTokens(scope, { nodeId: 'product-a' }, { themeOnly: true });
			expect(page.ancestryChain).toBeUndefined();
			expect(page.tokens.map((token) => token.id).sort()).toEqual(['brand.mark', 'color.surface']);
			for (const token of page.tokens) {
				for (const key of Object.keys(token)) {
					expect(['finalValue', 'id', 'resolvedAt', 'resolvedValue', 'value']).toContain(key);
				}
				expect(token).not.toHaveProperty('metadata');
				expect(token.resolvedAt).toBe('product-a');
			}
		}
	});

	it('scores compliance, refusing a node outside the bound branch and a loop it cannot validate', async () => {
		const db = await branches();
		const report = await analyzeCompliance({ db }, { nodeId: 'product-a' });
		expect(report).toMatchObject({ nodeId: 'product-a', compliant: true, score: 100 });

		const bound = await resolveBoundSubtree(db, 'product-a');
		expect((await refusal(analyzeCompliance({ db, bound }, { nodeId: 'product-b' }))).nodeId).toBe(
			'product-b',
		);
		expect((await refusal(analyzeCompliance({ db }, { nodeId: 'gone' }))).suggestion).toBe(
			"Use 'violet node list' to see available nodes",
		);

		await addOp(db, 'product-b', { type: 'copy', tokenId: 'loop', fromNode: 'product-a' });
		await addOp(db, 'product-a', { type: 'copy', tokenId: 'loop', fromNode: 'product-b' });
		const failed = await analyzeCompliance({ db }, { nodeId: 'product-a' }).then(
			() => null,
			(thrown: unknown) => thrown,
		);
		expect(failed).toBeInstanceOf(TokenDomainError);
		expect(failed).toMatchObject({
			code: 'VALIDATION_FAILED',
			message: 'Failed to validate tokens',
		});
	});

	it('records rule checks on the bound branch and compares each with the one before', async () => {
		const db = await borrowed();
		await db.addConstraint('product-a', {
			id: 'white-ish',
			name: 'white-ish',
			config: { type: 'pattern', pattern: '^#[ef]' },
			severity: 'error',
			applyTo: 'color.*',
			enabled: true,
		});
		await addOp(db, 'a-dark', {
			type: 'override',
			tokenId: 'color.surface',
			value: JSON.stringify('#000000'),
		});
		const bound = await resolveBoundSubtree(db, 'product-a');
		const scope = { db, bound };
		const first = await recordCheckSnapshot(scope, { takenAt: NOW, id: 'snap-1', actor: 'ci' });
		expect(first.snapshot).toMatchObject({
			id: 'snap-1',
			rootId: 'product-a',
			nodes: 2,
			actor: 'ci',
		});
		expect(first.snapshot.counts.total).toBeGreaterThan(1);
		expect(first.change).toBeNull();

		const later = '2026-10-30T00:00:00.000Z';
		await addOp(db, 'a-dark', {
			type: 'override',
			tokenId: 'color.surface',
			value: JSON.stringify('#ffffff'),
		});
		const second = await recordCheckSnapshot(scope, { takenAt: later, id: 'snap-2' });
		expect(second.change).toMatchObject({ previousAt: NOW, introduced: 0, fixed: 1 });
		expect(second.snapshot.counts.total).toBe(first.snapshot.counts.total - 1);

		// A refused check draws no id, so a host's id source stays where a replay expects it
		let drawn = 0;
		const id = () => `snap-${++drawn}`;
		expect(
			(await refusal(recordCheckSnapshot(scope, { rootId: 'product-b', takenAt: later, id })))
				.nodeId,
		).toBe('product-b');
		expect(drawn).toBe(0);
		expect((await recordCheckSnapshot(scope, { takenAt: later, id })).snapshot.id).toBe('snap-1');
	});

	it('reports trends inside the bound branch on the given clock', async () => {
		const db = await borrowed();
		const bound = await resolveBoundSubtree(db, 'product-a');
		await recordCheckSnapshot({ db, bound }, { takenAt: NOW, id: 'snap-1' });
		const now = Date.parse('2026-10-31T12:00:00.000Z');
		const report = await analyzeTrends({ db, bound }, { since: '7d' }, { now });
		expect(report.since).toBe(parseAuditTime('7d', now));
		expect(report.days).toHaveLength(8);
		expect(report.summary.nodes).toBe(2);
		expect(report.summary.history).toMatchObject({ days: 1, first: NOW });
		expect(report.summary.violations?.open.total).toBe(report.summary.violations?.undated);

		// Without the violation check, which refuses on its own, trends still names no other branch
		for (const include of [true, false]) {
			const input = { rootId: 'product-b', includeViolations: include, includeHistory: include };
			expect((await refusal(analyzeTrends({ db, bound }, input, { now }))).nodeId).toBe(
				'product-b',
			);
		}
		for (const input of [{ since: 'soon' }, { since: '2026-10-31', until: '2026-10-01' }]) {
			const refused = await analyzeTrends({ db }, input, { now }).then(
				() => null,
				(thrown: unknown) => thrown,
			);
			expect(refused).toMatchObject({ code: 'VALIDATION_ERROR' });
		}
	});

	it('builds the token matrix inside the bound branch, naming no other branch', async () => {
		const db = await borrowed();
		const unbound = await analyzeTokenMatrix({ db });
		expect(unbound.nodes.map((node) => node.id)).toEqual([
			'base',
			'product-a',
			'a-dark',
			'product-b',
		]);

		const bound = await resolveBoundSubtree(db, 'product-a');
		const scope = { db, bound };
		const matrix = await analyzeTokenMatrix(scope, { filter: 'brand.*' });
		expect(matrix.nodes.map((node) => node.id)).toEqual(['product-a', 'a-dark']);
		const mark = matrix.tokens.find((row) => row.id === 'brand.mark');
		expect(mark?.cells['product-a']).toMatchObject({ state: 'copy', outsideScope: true });
		expect(JSON.stringify(matrix)).not.toContain('product-b');

		expect(
			(await refusal(analyzeTokenMatrix(scope, { nodeIds: ['a-dark', 'product-b'] }))).nodeId,
		).toBe('product-b');
		expect((await refusal(analyzeTokenMatrix(scope, { rootId: 'base' }))).nodeId).toBe('base');
		expect((await refusal(analyzeTokenMatrix({ db }, { nodeIds: ['gone'] }))).nodeId).toBe('gone');

		for (const [input, code] of [
			[{ rootId: 'base', nodeIds: ['base'] }, 'VALIDATION_ERROR'],
			[{ cursor: 'not-a-cursor' }, 'VALIDATION_ERROR'],
			[{ around: 'color.surface' }, 'VALIDATION_ERROR'],
			[{ around: 'color.none', limit: 10 }, 'TOKEN_NOT_FOUND'],
		] as const) {
			const refused = await analyzeTokenMatrix({ db }, input).then(
				() => null,
				(thrown: unknown) => thrown,
			);
			expect(refused).toMatchObject({ code });
		}
	});

	it('refuses a matrix column outside the bound branch, and names no source a mix-in brings from it', async () => {
		const db = await borrowed();
		await addOp(db, 'product-b', {
			type: 'add',
			tokenId: 'space.b',
			value: JSON.stringify('4px'),
			metadata: JSON.stringify({ category: 'spacing' }),
		});
		await db.createNode(
			NodeSchema.parse({
				id: 'a-mix',
				name: 'a-mix',
				parentId: 'product-a',
				type: 'theme',
				includes: ['product-b'],
				createdAt: NOW,
				updatedAt: NOW,
			}),
		);
		const bound = await resolveBoundSubtree(db, 'product-a');
		const scope = { db, bound };
		const sibling = await db.getNode('product-b');
		const own = await db.getNode('a-mix');
		if (!sibling || !own) throw new Error('fixture');

		expect((await refusal(countTokenMatrix(scope, [own, sibling]))).nodeId).toBe('product-b');
		expect((await refusal(computeTokenMatrix(scope, [sibling]))).nodeId).toBe('product-b');

		const { rows } = await computeTokenMatrix(scope, [own], { tokenIds: ['space.b'] });
		expect(rows[0]?.cells['a-mix']).toMatchObject({
			resolvedValue: '4px',
			source: null,
			outsideScope: true,
		});
		const unbound = await computeTokenMatrix({ db }, [own], { tokenIds: ['space.b'] });
		expect(unbound.rows[0]?.cells['a-mix']).toMatchObject({ source: 'product-b' });

		// A copy loop inside the branch: the column is unresolved, without naming the chain
		await addOp(db, 'a-dark', { type: 'copy', tokenId: 'loop', fromNode: 'a-mix' });
		await addOp(db, 'a-mix', { type: 'copy', tokenId: 'loop', fromNode: 'a-dark' });
		const dark = await db.getNode('a-dark');
		if (!dark) throw new Error('fixture');
		const looped = await countTokenMatrix(scope, [dark]);
		expect(looped.nodes[0]?.error).toBe('Circular token inheritance or copy dependency detected');
	});

	it('scopeImpactReport redacts cross-branch node errors and violations for bound callers (#3633)', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'a-dark');
		const report: ChangeImpactReport = {
			nodeId: 'a-dark',
			changes: [{ type: 'override', tokenId: 'color.b', value: '#111111' }],
			nodes: [
				{
					id: 'a-dark',
					name: 'A dark',
					via: 'direct',
					through: 'product-b',
					effect: 'changes',
					error: 'Circular inheritance detected: a-dark -> product-b -> a-dark',
					tokens: [
						{
							tokenId: 'color.b',
							effect: 'changes',
							direct: true,
							before: {
								state: 'copy',
								value: '{secret.b.token}',
								source: 'product-b',
								fromNode: 'product-b',
								referenceError: {
									code: 'TOKEN_NOT_FOUND',
									message: "Reference '{secret.b.token}' not found",
									path: ['color.b', 'secret.b.token'],
								},
							},
							after: {
								state: 'override',
								value: '#111111',
								source: 'a-dark',
							},
						},
					],
					violations: {
						introduced: [
							{
								nodeId: 'a-dark',
								tokenId: 'color.b',
								value: '{secret.b.token}',
								source: 'product-b',
								inherited: true,
								constraintId: 'contrast-1',
								constraintName: 'Contrast',
								severity: 'error',
								code: 'CONTRAST_BELOW_THRESHOLD',
								message: 'Contrast against secret.b.bg ({secret.b.token}) failed',
								expected: '>= 4.5 against secret.b.bg',
								actual: '{secret.b.token}',
							},
						],
						resolved: [],
					},
				},
			],
			apply: [],
			summary: {
				nodes: 1,
				effects: {
					changes: 1,
					added: 0,
					removed: 0,
					shielded: 0,
					unaffected: 0,
					unresolved: 0,
				},
				violationsChecked: true,
				violationsIntroduced: 1,
				violationsResolved: 0,
			},
		};

		const scoped = scopeImpactReport(report, bound);
		const serialized = JSON.stringify(scoped);
		expect(serialized).not.toContain('product-b');
		expect(serialized).not.toContain('secret.b.token');
		expect(serialized).not.toContain('secret.b.bg');
		expect(scoped.nodes[0]?.error).toBe('Circular token inheritance or copy dependency detected');
		expect(scoped.nodes[0]?.violations.introduced[0]).toMatchObject({
			source: 'a-dark',
			value: UNRESOLVED_REFERENCE_TEXT,
			actual: UNRESOLVED_REFERENCE_TEXT,
		});
		expect(scoped.nodes[0]?.violations.introduced[0]?.expected).toBeUndefined();
	});

	it('scopeImpactReport redacts bare aliasOf in ramp:broken-ref and stringified composite references (#3633)', async () => {
		const db = await branches();
		const bound = await resolveBoundSubtree(db, 'a-dark');
		const report: ChangeImpactReport = {
			nodeId: 'a-dark',
			changes: [{ type: 'override', tokenId: 'space.gap', value: '8px' }],
			nodes: [
				{
					id: 'a-dark',
					name: 'A dark',
					via: 'direct',
					effect: 'changes',
					tokens: [
						{
							tokenId: 'space.gap',
							effect: 'changes',
							direct: true,
							before: {
								state: 'copy',
								value: '{secret.b.missing}',
								source: 'a-dark',
								fromNode: 'product-b',
								referenceError: {
									code: 'TOKEN_NOT_FOUND',
									message: "Referenced token 'secret.b.missing' not found",
									path: ['space.gap', 'secret.b.missing'],
								},
							},
							after: {
								state: 'override',
								value: '8px',
								source: 'a-dark',
							},
						},
					],
					violations: {
						introduced: [
							{
								nodeId: 'a-dark',
								tokenId: 'shadow.card',
								value: '{"first":"{secret.b.composite}"}',
								source: 'a-dark',
								inherited: false,
								constraintId: 'shadow-rule',
								constraintName: 'Shadow',
								severity: 'error',
								code: 'INVALID_VALUE',
								message: 'Invalid composite value',
								actual: '{"first":"{secret.b.composite}"}',
							},
						],
						resolved: [
							{
								nodeId: 'a-dark',
								tokenId: 'space.gap',
								value: '{secret.b.missing}',
								source: 'a-dark',
								inherited: false,
								constraintId: 'space-ramp',
								constraintName: 'Spacing ramp',
								severity: 'error',
								code: 'ramp:broken-ref',
								message: "Token 'space.gap' references unknown token",
								actual: 'secret.b.missing',
							},
						],
					},
				},
			],
			apply: [],
			summary: {
				nodes: 1,
				effects: {
					changes: 1,
					added: 0,
					removed: 0,
					shielded: 0,
					unaffected: 0,
					unresolved: 0,
				},
				violationsChecked: true,
				violationsIntroduced: 1,
				violationsResolved: 1,
			},
		};

		const scoped = scopeImpactReport(report, bound);
		const serialized = JSON.stringify(scoped);
		expect(serialized).not.toContain('secret.b.missing');
		expect(serialized).not.toContain('secret.b.composite');
		expect(scoped.nodes[0]?.violations.resolved[0]?.actual).toBe(UNRESOLVED_REFERENCE_TEXT);
		expect(scoped.nodes[0]?.violations.introduced[0]?.value).toBe(UNRESOLVED_REFERENCE_TEXT);
		expect(scoped.nodes[0]?.violations.introduced[0]?.actual).toBe(UNRESOLVED_REFERENCE_TEXT);
	});
});

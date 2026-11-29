/**
 * The theme's outputs (2.1, 2.3): the contract, `loam-theme.css` and `loam-theme.json`, rendered
 * here rather than by Violet's exporters, which have no per-theme override diff.
 */
import { type ConstraintSeverity, validateConstraints } from '@lushly-dev/violet-core';
import { tokenCustomProperty, VIOLET_CSS_PREFIX } from '@lushly-dev/violet-runtime/property';
import { type ComponentExport, renderComponentExport } from './components.js';
import {
	buildLoamTree,
	type ContractKind,
	type ContractType,
	CSS_THEMES,
	compactNode,
	contractTypeOf,
	isPrimitive,
	NODE_IDS,
	ROOT_NODE,
	type TreeFile,
	themeNode,
} from './tree/index.js';

/**
 * The contract's version: 3 after Scales (#1111, #2197) retired 16 positional ladder tokens,
 * added `space.inline.hairline`, and renamed 25 semantic tokens to purpose-named ids.
 */
export const CONTRACT_VERSION = 3;

export interface ContractEntry {
	property: string;
	type: ContractType;
	kind: ContractKind;
}

export interface Contract {
	contractVersion: typeof CONTRACT_VERSION;
	tokens: Record<string, ContractEntry>;
}

/**
 * A token of `@lushly-dev/violet-runtime`'s preloaded source, with the resolved value; the
 * runtime takes the node as its `resolvedAt`.
 */
export interface Token {
	id: string;
	value: string;
}

/** A broken reference, which no output may contain. */
export interface BrokenReference {
	nodeId: string;
	tokenId: string;
	message: string;
}

/** A Violet constraint violation reported on a resolved Loam node. */
export interface ConstraintIssue {
	nodeId: string;
	tokenId: string;
	constraintId: string;
	severity: ConstraintSeverity;
	code?: string;
	message: string;
}

export interface ResolvedTree {
	/** Per node, every exported token (no `ref.*`) by id, in id order. */
	nodes: Map<string, Map<string, string>>;
	brokenReferences: BrokenReference[];
	constraintIssues: ConstraintIssue[];
}

/**
 * The custom property of a Loam id: violet-runtime's one naming rule under the components' prefix,
 * `--violet-` and the id with `.` replaced by `-` (`color.surface.page` →
 * `--violet-color-surface-page`). Loam's own ids, `shell.*` and density among them, take the same
 * rule, so the whole tree is named as Violet's CSS exporter names it.
 */
export const cssProperty = (id: string): string => tokenCustomProperty(id, VIOLET_CSS_PREFIX);

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function resolveTree(files?: readonly TreeFile[]): Promise<ResolvedTree> {
	const tree = await buildLoamTree(files);
	const nodes = new Map<string, Map<string, string>>();
	const brokenReferences: BrokenReference[] = [];
	const constraintIssues: ConstraintIssue[] = [];
	for (const nodeId of NODE_IDS) {
		const tokens = await tree.resolve(nodeId);
		for (const token of tokens)
			if (token.referenceError)
				brokenReferences.push({ nodeId, tokenId: token.id, message: token.referenceError.message });
		const report = await validateConstraints(tree.db, nodeId, { onlyViolating: true });
		for (const result of report.results)
			for (const violation of result.violations)
				constraintIssues.push({
					nodeId,
					tokenId: result.tokenId,
					constraintId: violation.constraintId,
					severity: violation.severity,
					...(violation.code ? { code: violation.code } : {}),
					message: violation.message,
				});
		const exported = tokens
			.filter((token) => !isPrimitive(token.id))
			.sort((a, b) => byId(a.id, b.id));
		nodes.set(nodeId, new Map(exported.map((token) => [token.id, String(token.resolvedValue)])));
	}
	return { nodes, brokenReferences, constraintIssues };
}

const node = (resolved: ResolvedTree, nodeId: string): Map<string, string> => {
	const tokens = resolved.nodes.get(nodeId);
	if (!tokens) throw new Error(`Node '${nodeId}' is not in the tree`);
	return tokens;
};

export function renderContract(resolved: ResolvedTree): Contract {
	const tokens: Record<string, ContractEntry> = {};
	for (const id of node(resolved, ROOT_NODE).keys())
		tokens[id] = {
			property: cssProperty(id),
			type: contractTypeOf(id),
			kind: id.startsWith('shell.') ? 'shell' : 'component',
		};
	return { contractVersion: CONTRACT_VERSION, tokens };
}

/** The tokens of `nodeId` whose resolved value differs from `baseId`'s. */
function diff(resolved: ResolvedTree, nodeId: string, baseId: string): [string, string][] {
	const base = node(resolved, baseId);
	return [...node(resolved, nodeId)].filter(([id, value]) => base.get(id) !== value);
}

function block(selector: string, tokens: Iterable<[string, string]>): string {
	const lines = [...tokens].map(([id, value]) => `\t${cssProperty(id)}: ${value};`);
	return `${selector} {\n${lines.join('\n')}\n}\n`;
}

const themeSelector = (theme: string) => `[data-loam-theme="${theme}"]`;

export function renderCss(resolved: ResolvedTree): string {
	const light = themeNode('light');
	const blocks = [
		block(`:root,\n${themeSelector('light')}`, node(resolved, light)),
		...CSS_THEMES.filter((theme) => theme !== 'light').map((theme) =>
			block(themeSelector(theme), diff(resolved, themeNode(theme), light))
		),
		...CSS_THEMES.map((theme) =>
			block(
				`${themeSelector(theme)}[data-loam-density="compact"]`,
				diff(resolved, compactNode(theme), themeNode(theme))
			)
		),
	];
	return [
		"/* Generated by @lushly-dev/loam-theme's theme:build from Loam's Violet tree; do not edit. */\n",
		...blocks,
	].join('\n');
}

export function renderThemeJson(resolved: ResolvedTree): {
	contractVersion: typeof CONTRACT_VERSION;
	nodes: Record<string, Token[]>;
} {
	const nodes: Record<string, Token[]> = {};
	for (const nodeId of NODE_IDS)
		nodes[nodeId] = [...node(resolved, nodeId)].map(([id, value]) => ({ id, value }));
	return { contractVersion: CONTRACT_VERSION, nodes };
}

/** JSON as the repository writes it: tab indentation and a final newline. */
export const toJson = (value: unknown): string => `${JSON.stringify(value, null, '\t')}\n`;

export interface ThemeOutputs {
	resolved: ResolvedTree;
	contract: Contract;
	files: { 'loam-theme.css': string; 'loam-theme.json': string; 'contract.json': string };
	/** The component token export of 2.4, committed in `violet-elements`, not written to `dist/`. */
	componentExport: ComponentExport;
	componentExportJson: string;
}

export async function buildOutputs(files?: readonly TreeFile[]): Promise<ThemeOutputs> {
	const resolved = await resolveTree(files);
	const contract = renderContract(resolved);
	const componentExport = renderComponentExport(resolved, contract);
	return {
		resolved,
		contract,
		componentExport,
		componentExportJson: toJson(componentExport),
		files: {
			'loam-theme.css': renderCss(resolved),
			'loam-theme.json': toJson(renderThemeJson(resolved)),
			'contract.json': toJson(contract),
		},
	};
}

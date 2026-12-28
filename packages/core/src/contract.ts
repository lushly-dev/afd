/**
 * @fileoverview The version of the AFD contract this package implements, and helpers for
 * advertising and reading `_meta["dev.afd/contract"]` (`spec/tool-strategies.md#contract-advertisement`).
 */

/**
 * The AFD contract version (`spec/VERSION` in the repository) that this implementation follows.
 *
 * It is the version of the contract's core (result and errors, dispatch, validation, batch and
 * pipeline, exposure and the meta-tools) that every AFD language shares; each profile has its own
 * version in `spec/registry.json`. Its `MAJOR.MINOR` version is independent of the package
 * version: implementations that report the same contract version are meant to agree on everything
 * the core covers.
 *
 * `afd-help` reports it as `contractVersion`.
 */
export const AFD_CONTRACT_VERSION: string = '1.0';

/** The `_meta` key carrying the server's contract advertisement on `server/discover` and `initialize`. */
export const AFD_CONTRACT_META_KEY = 'dev.afd/contract';

/** One advertised profile entry inside `_meta["dev.afd/contract"].profiles`. */
export interface ServerContractProfile {
	readonly version: string;
}

/** The parsed AFD contract advertised by a server on `server/discover` or `initialize`. */
export interface ServerContract {
	readonly version: string;
	readonly profiles: Readonly<Record<string, ServerContractProfile>>;
}

/**
 * Constant table of the profiles TypeScript implements in full (every non-`na` capability in
 * `spec/capabilities/typescript.json` is `yes`), mapped to each profile's version in
 * `spec/registry.json`. Checked against `spec/registry.json` and `spec/capabilities/typescript.json`
 * by `contract-advertisement-vectors.test.ts`.
 */
export const TS_SUPPORTED_PROFILES: Readonly<Record<string, string>> = /*#__PURE__*/ Object.freeze({
	'app-calls': '1.0',
	approvals: '1.0',
	'atomic-batch': '1.0',
	authorization: '1.1',
	confirmations: '1.0',
	contexts: '1.0',
	http: '1.0',
	idempotency: '1.0',
	journal: '1.0',
	'output-budgets': '1.0',
	'resource-subscriptions': '1.0',
	'resources-and-skills': '1.1',
	'server-card': '1.0',
	streaming: '1.0',
	tasks: '1.1',
});

/** Ascending Unicode code-point comparator (matches canonical JSON key order). */
function compareCodePoints(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Build a wire-ready `ServerContract` with `profiles` keys sorted in ascending Unicode code-point
 * order (`spec/tool-strategies.md#contract-advertisement`).
 */
export function buildServerContract(
	profiles: Readonly<Record<string, string>>,
	version: string = AFD_CONTRACT_VERSION
): ServerContract {
	const entries: Array<[string, ServerContractProfile]> = [];
	for (const id of Object.keys(profiles).sort(compareCodePoints)) {
		const profileVersion = profiles[id];
		if (typeof profileVersion === 'string' && profileVersion.length > 0) {
			entries.push([id, { version: profileVersion }]);
		}
	}
	return { version, profiles: Object.fromEntries(entries) };
}

/**
 * Leniently parse `_meta["dev.afd/contract"]` from an MCP `server/discover` or `initialize`
 * `_meta` object (`spec/tool-strategies.md#contract-advertisement`, rules 3 and 4).
 *
 * Returns `undefined` when the key is absent or the whole value is malformed; never throws.
 * Drops malformed individual profile entries while keeping valid and unrecognized profiles.
 */
export function parseServerContract(meta: unknown): ServerContract | undefined {
	if (!isPlainObject(meta)) return undefined;
	const raw = meta[AFD_CONTRACT_META_KEY];
	if (!isPlainObject(raw)) return undefined;
	if (typeof raw.version !== 'string' || raw.version.length === 0) return undefined;
	if (!isPlainObject(raw.profiles)) return undefined;

	const entries: Array<[string, ServerContractProfile]> = [];
	for (const id of Object.keys(raw.profiles).sort(compareCodePoints)) {
		const entry = raw.profiles[id];
		if (!isPlainObject(entry)) continue;
		if (typeof entry.version !== 'string' || entry.version.length === 0) continue;
		entries.push([id, { version: entry.version }]);
	}
	return { version: raw.version, profiles: Object.fromEntries(entries) };
}

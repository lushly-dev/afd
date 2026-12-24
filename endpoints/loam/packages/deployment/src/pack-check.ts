/**
 * @fileoverview Standalone `loam pack check` layout validation (phase 5 specification, 9.6, T42, P5-B7).
 * Filesystem/symlink/TOCTOU/hashing helpers live in `pack-fs.ts`; deployment-aware resolution lives
 * in `pack-resolve.ts`. Runs ZERO code from any pack directory.
 */

import { resolve } from 'node:path';
import {
	type CandidateConnectorV1,
	findReservedInputFields,
	isForbiddenSpecialistTool,
	isReservedInstanceId,
	isReservedPackId,
	PACK_ID_PATTERN,
	PACK_LIMITS_V1,
	PACK_SEMVER_PATTERN,
	type PackCommandParameterV1,
	type PackCommandV1,
	type PackManifestV1,
	type PackSkillV1,
	type PackSpecialistV1,
	type ProjectionPackV5,
	readPackManifest,
	type SpecialistBudgetV1,
	saysShellName,
} from '@lushly-dev/loam-manifest';
import { inputSchemaProblem } from '@lushly-dev/loam-manifest/validate';
import type { DeploymentFinding } from './deployment-analysis.js';
import { parseMarkdownFrontmatter } from './pack-frontmatter.js';
import {
	byteLength,
	checkPathNoSymlinks,
	computePackDigest,
	decodeUtf8Strict,
	packRefusal,
	SCRIPT_EXT_RE,
	type ScannedFile,
	walkPackFiles,
} from './pack-fs.js';
import { parseManifestToml } from './toml.js';

export { computePackDigest } from './pack-fs.js';

const COMMAND_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const INSTANCE_ID_PATTERN = /^[a-z][a-z0-9]{0,31}$/;
const DISPLAY_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u;
const BODY_FORBIDDEN = /(?:[\p{Cf}\p{Cs}\p{Bidi_Control}]|(?![\n\r\t])\p{Cc})/u;
const SCRIPT_REF_RE = /(?:^|[\s(`"'[])(?:\.\/)?(?:skills\/[a-z0-9-]+\/)?scripts\/[A-Za-z0-9._-]+/i;
const PARAM_KEYS = new Set(['name', 'title', 'description', 'type', 'required', 'default']);

/** Raw specialist parsed from source before deployment pinning. */
export interface ParsedPackSpecialist {
	id: string;
	title: string;
	description: string;
	instructions: string;
	tools: string[];
	input_schema?: Record<string, unknown>;
	budget?: SpecialistBudgetV1;
}

/** Raw connector parsed from `.mcp.json` for CLI-only `suggestedToml` generation. */
export interface ParsedMcpConnector {
	id: string;
	transport: 'stdio' | 'http';
	command?: string[];
	url?: string;
	envKeys?: string[];
}

export interface PackCheckReport {
	ok: boolean;
	refusals: DeploymentFinding[];
	warnings: DeploymentFinding[];
	form?: 'skill' | 'role-source' | 'role-manifest';
	id?: string;
	title?: string;
	version?: string;
	description?: string;
	bundleSha256?: string;
	files?: number;
	skills: PackSkillV1[];
	commands: PackCommandV1[];
	specialists: ParsedPackSpecialist[];
	/** Preserved pinned tools when checking an already-projected `pack-manifest.json`. */
	pinnedSpecialists?: PackSpecialistV1[];
	candidateConnectors: CandidateConnectorV1[];
	/** CLI-only reviewable `[apps.<id>]` TOML snippets with fail-closed defaults; NEVER written to projection/manifest. */
	suggestedToml: string[];
}

export interface PackCheckOptions {
	dir?: string;
	/** Optional base directory (e.g. deployment config dir) for relative symlink path-walk verification. */
	relativeFrom?: string;
}

export interface ResolvedPackEffect {
	id: string;
	directory: string;
	manifest: PackManifestV1;
	/** Exact serialized UTF-8 bytes written to `packs/<id>/pack-manifest.json`, authenticated by `projection.manifestSha256`. */
	manifestText: string;
	projection: ProjectionPackV5;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function checkNoScriptRef(
	key: string,
	text: string,
	frontmatter: Record<string, unknown> | undefined,
	refusals: DeploymentFinding[]
): void {
	if (frontmatter) {
		for (const forbidden of ['scripts', 'hooks', 'exec', 'command', 'run']) {
			if (Object.hasOwn(frontmatter, forbidden)) {
				refusals.push(
					packRefusal(
						`${key}.${forbidden}`,
						`Key \`${forbidden}\` is forbidden in pack files: scripts and executable hooks cannot run.`,
						`Remove \`${forbidden}\` from \`${key}\`.`
					)
				);
			}
		}
	}
	if (SCRIPT_REF_RE.test(text)) {
		refusals.push(
			packRefusal(
				key,
				`\`${key}\` references a script under \`scripts/\`, which is forbidden and non-executable.`,
				'Remove script references; declare allowed app commands on a specialist instead.'
			)
		);
	}
}

function validateSafeDisplay(
	key: string,
	value: unknown,
	max: number,
	refusals: DeploymentFinding[],
	checkShellName = false
): string | undefined {
	if (
		typeof value !== 'string' ||
		value.length < 1 ||
		value.length > max ||
		DISPLAY_FORBIDDEN.test(value)
	) {
		refusals.push(
			packRefusal(key, `\`${key}\` must be a non-empty safe string of at most ${max} characters.`)
		);
		return undefined;
	}
	if (checkShellName && saysShellName(value)) {
		refusals.push(
			packRefusal(
				key,
				`\`${key}\` must not contain the reserved shell name "Loam".`,
				'Choose a title that does not include "Loam".'
			)
		);
		return undefined;
	}
	return value;
}

function schemaDepth(value: unknown, depth = 0): number {
	if (typeof value !== 'object' || value === null) return depth;
	if (depth > PACK_LIMITS_V1.maxSpecialistSchemaDepth + 1) return depth;
	const items = Array.isArray(value) ? value : Object.values(value);
	let max = depth;
	for (const item of items) {
		const sub = schemaDepth(item, depth + 1);
		if (sub > max) max = sub;
	}
	return max;
}

function validateSpecialistToolSyntax(
	key: string,
	tool: unknown,
	refusals: DeploymentFinding[]
): string | undefined {
	if (typeof tool !== 'string' || tool.length === 0) {
		refusals.push(packRefusal(key, 'Specialist tool entry must be a non-empty command name.'));
		return undefined;
	}
	if (tool.includes('*')) {
		refusals.push(
			packRefusal(
				key,
				`Wildcard \`${tool}\` is forbidden in specialist tools.`,
				'List each allowed `domain-action` command explicitly.'
			)
		);
		return undefined;
	}
	if (!COMMAND_NAME.test(tool)) {
		refusals.push(
			packRefusal(
				key,
				`Tool \`${tool}\` is not a valid \`domain-action\` command name.`,
				'Use lowercase kebab-case `domain-action` command names.'
			)
		);
		return undefined;
	}
	if (isForbiddenSpecialistTool(tool)) {
		refusals.push(
			packRefusal(
				key,
				`Shell or privileged command \`${tool}\` is forbidden in pack specialist tools.`,
				'Declare only installed app commands that are exposed to agents.'
			)
		);
		return undefined;
	}
	return tool;
}

/** Validate a specialist `input_schema` with Step 11 (`loam-rules.ts`) parity. */
function validateSpecialistInputSchema(
	key: string,
	rawSchema: unknown,
	refusals: DeploymentFinding[]
): Record<string, unknown> | undefined {
	if (!isRecord(rawSchema)) {
		refusals.push(packRefusal(key, '`input_schema` must be a JSON Schema object.'));
		return undefined;
	}
	if (schemaDepth(rawSchema) > PACK_LIMITS_V1.maxSpecialistSchemaDepth) {
		refusals.push(
			packRefusal(key, `\`input_schema\` exceeds depth ${PACK_LIMITS_V1.maxSpecialistSchemaDepth}.`)
		);
		return undefined;
	}
	const serialized = JSON.stringify(rawSchema);
	if (byteLength(serialized) > PACK_LIMITS_V1.maxSpecialistSchemaBytes) {
		refusals.push(
			packRefusal(key, `\`input_schema\` exceeds ${PACK_LIMITS_V1.maxSpecialistSchemaBytes} bytes.`)
		);
		return undefined;
	}
	const problem = inputSchemaProblem(rawSchema);
	if (problem) {
		refusals.push(
			packRefusal(
				key,
				`Specialist \`input_schema\` is invalid: ${problem[0]}.`,
				problem[1] ?? 'Provide a valid JSON Schema with `type: "object"`.'
			)
		);
		return undefined;
	}
	const reservedHits = findReservedInputFields(rawSchema, key);
	for (const hit of reservedHits) {
		refusals.push(
			packRefusal(hit.pointer, `\`input_schema\` must not declare reserved field \`${hit.field}\`.`)
		);
	}
	return reservedHits.length > 0 ? undefined : rawSchema;
}

function parseBudget(
	raw: unknown,
	key: string,
	refusals: DeploymentFinding[]
): SpecialistBudgetV1 | undefined {
	if (raw === undefined) return undefined;
	if (!isRecord(raw)) {
		refusals.push(packRefusal(key, '`budget` must be an object.'));
		return undefined;
	}
	const allowed = new Set(['calls', 'rounds', 'inputTokens', 'outputTokens', 'seconds']);
	for (const k of Object.keys(raw)) {
		if (!allowed.has(k)) refusals.push(packRefusal(`${key}.${k}`, `Unknown budget key \`${k}\`.`));
	}
	const bounds: ReadonlyArray<[keyof SpecialistBudgetV1, number, number]> = [
		['calls', 1, 200],
		['rounds', 1, 50],
		['inputTokens', 1_000, 4_000_000],
		['outputTokens', 256, 131_072],
		['seconds', 5, 1_800],
	];
	const out: SpecialistBudgetV1 = {};
	for (const [field, min, max] of bounds) {
		const val = raw[field];
		if (val === undefined) continue;
		if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
			refusals.push(
				packRefusal(`${key}.${field}`, `\`${field}\` must be an integer in ${min}..${max}.`)
			);
			continue;
		}
		out[field] = val;
	}
	return out;
}

/** Verify a generated `suggestedToml` snippet parses back as exactly one fail-closed `[apps.<id>]` table. */
function verifySuggestedToml(
	snippet: string,
	instanceId: string,
	transport: 'stdio' | 'http'
): boolean {
	try {
		const parsed = parseManifestToml(snippet);
		if (!isRecord(parsed)) return false;
		const topKeys = Object.keys(parsed);
		if (topKeys.length !== 1 || topKeys[0] !== 'apps') return false;
		const apps = parsed.apps;
		if (!isRecord(apps)) return false;
		const appKeys = Object.keys(apps);
		if (appKeys.length !== 1 || appKeys[0] !== instanceId) return false;
		const table = apps[instanceId];
		if (!isRecord(table)) return false;
		return (
			table.app === instanceId &&
			table.audience === 'person' &&
			table.transport === transport &&
			table.labels === 'whole' &&
			table.approvals === 'none' &&
			table.views === false
		);
	} catch {
		return false;
	}
}

/** Canonical mapping from a `.mcp.json` connector id (e.g. `my-tracker`) to its deployment instance id (`mytracker`). */
export function connectorInstanceId(id: string): string {
	return id.replaceAll('-', '');
}

function parseMcpJson(
	file: ScannedFile,
	refusals: DeploymentFinding[]
): { connectors: CandidateConnectorV1[]; parsed: ParsedMcpConnector[]; suggestedToml: string[] } {
	const text = decodeUtf8Strict(file, refusals);
	if (text === undefined) return { connectors: [], parsed: [], suggestedToml: [] };
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		refusals.push(
			packRefusal(
				'.mcp.json',
				'`.mcp.json` is not valid JSON.',
				'Fix the JSON syntax in `.mcp.json`.'
			)
		);
		return { connectors: [], parsed: [], suggestedToml: [] };
	}
	if (!isRecord(json) || !isRecord(json.mcpServers)) {
		refusals.push(
			packRefusal(
				'.mcp.json',
				'`.mcp.json` must be an object with an `mcpServers` map.',
				'Use `{ "mcpServers": { "<id>": { ... } } }`.'
			)
		);
		return { connectors: [], parsed: [], suggestedToml: [] };
	}
	const entries = Object.entries(json.mcpServers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (entries.length > PACK_LIMITS_V1.maxCandidateConnectors) {
		refusals.push(
			packRefusal(
				'.mcp.json',
				`At most ${PACK_LIMITS_V1.maxCandidateConnectors} connectors are allowed in \`.mcp.json\`.`
			)
		);
		return { connectors: [], parsed: [], suggestedToml: [] };
	}
	const connectors: CandidateConnectorV1[] = [];
	const parsed: ParsedMcpConnector[] = [];
	const suggestedToml: string[] = [];
	const seenInstanceIds = new Map<string, string>();
	for (const [id, rawServer] of entries) {
		const key = `.mcp.json#mcpServers.${id}`;
		if (!PACK_ID_PATTERN.test(id) || isReservedPackId(id)) {
			refusals.push(
				packRefusal(
					key,
					`Connector id \`${id}\` must match ^[a-z][a-z0-9-]{0,31}$ and not be reserved.`
				)
			);
			continue;
		}
		const suggestedId = connectorInstanceId(id);
		if (!INSTANCE_ID_PATTERN.test(suggestedId) || isReservedInstanceId(suggestedId)) {
			refusals.push(
				packRefusal(
					key,
					`Connector id \`${id}\` does not map to a valid non-reserved deployment instance id.`
				)
			);
			continue;
		}
		const priorId = seenInstanceIds.get(suggestedId);
		if (priorId !== undefined) {
			refusals.push(
				packRefusal(
					key,
					`Connector id \`${id}\` collides with \`${priorId}\` after instance id normalization (\`${suggestedId}\`).`,
					'Give each connector in `.mcp.json` a distinct normalized instance id.'
				)
			);
			continue;
		}
		seenInstanceIds.set(suggestedId, id);
		if (!isRecord(rawServer)) {
			refusals.push(packRefusal(key, 'Connector definition must be an object.'));
			continue;
		}
		const hasCommand = typeof rawServer.command === 'string' && rawServer.command.length > 0;
		const hasUrl = typeof rawServer.url === 'string' && rawServer.url.length > 0;
		if (hasCommand === hasUrl) {
			refusals.push(
				packRefusal(
					key,
					`Connector \`${id}\` must specify either \`command\` (stdio) or \`url\` (http), not both or neither.`
				)
			);
			continue;
		}
		const transport: 'stdio' | 'http' = hasUrl ? 'http' : 'stdio';

		let args: string[] = [];
		if (rawServer.args !== undefined) {
			if (
				!Array.isArray(rawServer.args) ||
				!rawServer.args.every((item) => typeof item === 'string')
			) {
				refusals.push(
					packRefusal(`${key}.args`, `Connector \`${id}\` \`args\` must be an array of strings.`)
				);
				continue;
			}
			args = rawServer.args as string[];
		}

		let envKeys: string[] = [];
		if (rawServer.env !== undefined) {
			if (!isRecord(rawServer.env)) {
				refusals.push(
					packRefusal(`${key}.env`, `Connector \`${id}\` \`env\` must be an object map.`)
				);
				continue;
			}
			const keys = Object.keys(rawServer.env);
			const invalidEnvKey = keys.find((envKey) => !ENV_KEY_PATTERN.test(envKey));
			if (invalidEnvKey !== undefined) {
				refusals.push(
					packRefusal(
						`${key}.env`,
						`Connector \`${id}\` has an invalid environment variable name in \`env\`.`,
						'Use standard POSIX environment variable names matching ^[A-Za-z_][A-Za-z0-9_]{0,127}$.'
					)
				);
				continue;
			}
			envKeys = keys;
		}

		// CLI-only reviewable snippet with fail-closed defaults (never leaks env secret values!)
		const lines = [
			`# Candidate connector from .mcp.json (review before adding to loam.deployment.toml)`,
			`[apps.${suggestedId}]`,
			`app = ${JSON.stringify(suggestedId)}`,
			`package = ${JSON.stringify(`./apps/${suggestedId}`)}`,
			`audience = "person"`,
			`transport = ${JSON.stringify(transport)}`,
			...(transport === 'http'
				? [`url = ${JSON.stringify(rawServer.url as string)}`]
				: [`command = ${JSON.stringify([rawServer.command as string, ...args])}`]),
			`labels = "whole"`,
			`approvals = "none"`,
			`views = false`,
			...(envKeys.length > 0
				? [
						`# Required environment variables (supply via bearer_file / OS keychain, never commit): ${envKeys.join(', ')}`,
					]
				: []),
		];
		const snippet = lines.join('\n');
		if (!verifySuggestedToml(snippet, suggestedId, transport)) {
			refusals.push(
				packRefusal(
					key,
					`Connector \`${id}\` could not be rendered into a safe, single-table \`[apps.${suggestedId}]\` TOML snippet.`
				)
			);
			continue;
		}

		connectors.push({ id, transport, status: 'candidate' });
		parsed.push({
			id,
			transport,
			...(hasCommand ? { command: [rawServer.command as string, ...args] } : {}),
			...(hasUrl ? { url: rawServer.url as string } : {}),
			...(envKeys.length > 0 ? { envKeys } : {}),
		});
		suggestedToml.push(snippet);
	}
	return { connectors, parsed, suggestedToml };
}

/**
 * Standalone `loam pack check [<dir>]`: validates either an Agent Skills directory (`SKILL.md`)
 * or a Role Plugin directory (`pack.toml` / `pack-manifest.json`) with ZERO code execution.
 */
export async function checkPackDirectory(options: PackCheckOptions = {}): Promise<PackCheckReport> {
	const dir = options.dir ?? '.';
	const absRoot = resolve(dir);
	const refusals: DeploymentFinding[] = [];
	const warnings: DeploymentFinding[] = [];
	const empty = (): PackCheckReport => ({
		ok: false,
		refusals,
		warnings,
		skills: [],
		commands: [],
		specialists: [],
		candidateConnectors: [],
		suggestedToml: [],
	});

	const verifiedRoot = await checkPathNoSymlinks(absRoot, options.relativeFrom, refusals);
	if (!verifiedRoot) return empty();

	const scanned = await walkPackFiles(verifiedRoot, refusals, warnings);
	if (refusals.length > 0) return empty();

	const byPath = new Map(scanned.map((f) => [f.relPath, f]));
	const bundleSha256 = computePackDigest(scanned);

	const hasPackToml = byPath.has('pack.toml');
	const hasPackJson = byPath.has('pack-manifest.json');
	const hasRootSkill = byPath.has('SKILL.md');

	if (hasPackToml && hasPackJson) {
		refusals.push(
			packRefusal(
				'pack.toml',
				'Directory holds both `pack.toml` and `pack-manifest.json`.',
				'Keep `pack.toml` in source packs or `pack-manifest.json` in projected bundles, not both.'
			)
		);
		return empty();
	}

	// Shape 1: Agent Skills directory (root `SKILL.md` only)
	if (!hasPackToml && !hasPackJson) {
		if (!hasRootSkill) {
			refusals.push(
				packRefusal(
					'.',
					'Directory holds none of `pack.toml`, `pack-manifest.json`, or `SKILL.md`.',
					'Provide a role plugin directory (`pack.toml`) or an Agent Skills directory (`SKILL.md`).'
				)
			);
			return empty();
		}
		const skillFile = byPath.get('SKILL.md') as ScannedFile;
		const text = decodeUtf8Strict(skillFile, refusals);
		if (text === undefined) return empty();
		const fm = parseMarkdownFrontmatter(text);
		if (!fm.ok) {
			refusals.push(packRefusal('SKILL.md', fm.message));
			return empty();
		}
		checkNoScriptRef('SKILL.md', fm.body, fm.data, refusals);
		const allowedRootKeys = new Set(['name', 'title', 'version', 'description']);
		for (const k of Object.keys(fm.data)) {
			if (!allowedRootKeys.has(k)) {
				refusals.push(packRefusal(`SKILL.md.${k}`, `Unexpected frontmatter key \`${k}\`.`));
			}
		}
		const name = fm.data.name;
		if (typeof name !== 'string' || !PACK_ID_PATTERN.test(name) || isReservedPackId(name)) {
			refusals.push(
				packRefusal(
					'SKILL.md.name',
					'Root `SKILL.md` `name` must match ^[a-z][a-z0-9-]{0,31}$ and not be a reserved shell domain.'
				)
			);
		}
		const title = validateSafeDisplay(
			'SKILL.md.title',
			!Object.hasOwn(fm.data, 'title') || fm.data.title === undefined ? name : fm.data.title,
			80,
			refusals,
			true
		);
		const description = validateSafeDisplay(
			'SKILL.md.description',
			fm.data.description,
			500,
			refusals
		);
		const version =
			!Object.hasOwn(fm.data, 'version') || fm.data.version === undefined
				? '0.1.0'
				: fm.data.version;
		if (typeof version !== 'string' || !PACK_SEMVER_PATTERN.test(version)) {
			refusals.push(packRefusal('SKILL.md.version', '`version` must be valid semver.'));
		}
		if (BODY_FORBIDDEN.test(fm.body)) {
			refusals.push(
				packRefusal('SKILL.md', 'Skill body contains forbidden control/bidi characters.')
			);
		}
		if (byteLength(fm.body) > PACK_LIMITS_V1.maxSkillBytes) {
			refusals.push(
				packRefusal(
					'SKILL.md',
					`Skill body exceeds ${PACK_LIMITS_V1.maxSkillBytes} bytes (16 KiB).`
				)
			);
		}
		// Reject unexpected non-script binaries outside scripts/ and enforce strict UTF-8 on every file
		for (const file of scanned) {
			if (file.relPath === 'SKILL.md' || file.isScript) continue;
			if (SCRIPT_EXT_RE.test(file.relPath)) {
				refusals.push(
					packRefusal(
						file.relPath,
						`Executable/script file \`${file.relPath}\` is not allowed outside \`scripts/\`.`
					)
				);
				continue;
			}
			decodeUtf8Strict(file, refusals);
		}
		if (refusals.length > 0) return empty();
		const id = name as string;
		const skill: PackSkillV1 = {
			id,
			title: title as string,
			description: description as string,
			body: fm.body,
		};
		return {
			ok: true,
			refusals: [],
			warnings,
			form: 'skill',
			id,
			title: title as string,
			version: version as string,
			description: description as string,
			bundleSha256,
			files: scanned.length,
			skills: [skill],
			commands: [],
			specialists: [],
			candidateConnectors: [],
			suggestedToml: [],
		};
	}

	// Shape 2a: Projected/checked `pack-manifest.json`
	if (hasPackJson) {
		// Enforce loose-script, strict UTF-8, and unexpected-file checks on all sibling files
		for (const file of scanned) {
			if (file.relPath === 'pack-manifest.json') continue;
			if (SCRIPT_EXT_RE.test(file.relPath)) {
				refusals.push(
					packRefusal(
						file.relPath,
						`Executable/script file \`${file.relPath}\` is not allowed in a projected pack directory.`
					)
				);
				continue;
			}
			decodeUtf8Strict(file, refusals);
			refusals.push(
				packRefusal(
					file.relPath,
					`Unexpected sibling file \`${file.relPath}\` in a projected \`pack-manifest.json\` directory.`,
					'Keep only `pack-manifest.json` in a projected pack directory, or use `pack.toml` for source packs.'
				)
			);
		}

		const mfFile = byPath.get('pack-manifest.json') as ScannedFile;
		const text = decodeUtf8Strict(mfFile, refusals);
		if (text === undefined) return empty();
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			refusals.push(packRefusal('pack-manifest.json', '`pack-manifest.json` is not valid JSON.'));
			return empty();
		}
		const checked = readPackManifest(parsed);
		if (!checked.ok) {
			refusals.push(...checked.refusals);
			return empty();
		}
		const m = checked.manifest;
		for (const [si, skill] of m.skills.entries()) {
			checkNoScriptRef(`skills[${si}]`, skill.body, undefined, refusals);
		}
		for (const [ci, cmd] of m.commands.entries()) {
			checkNoScriptRef(`commands[${ci}]`, cmd.template, undefined, refusals);
		}
		for (const [ai, spec] of m.specialists.entries()) {
			checkNoScriptRef(`specialists[${ai}]`, spec.instructions, undefined, refusals);
			for (const [ti, pin] of spec.tools.entries()) {
				validateSpecialistToolSyntax(`specialists[${ai}].tools[${ti}].tool`, pin.tool, refusals);
			}
			if (spec.input_schema !== undefined) {
				validateSpecialistInputSchema(
					`specialists[${ai}].input_schema`,
					spec.input_schema,
					refusals
				);
			}
		}
		const seenConnectorInstances = new Map<string, string>();
		for (const [ci, connector] of m.candidateConnectors.entries()) {
			const normalizedId = connectorInstanceId(connector.id);
			const priorId = seenConnectorInstances.get(normalizedId);
			if (priorId !== undefined) {
				refusals.push(
					packRefusal(
						`candidateConnectors[${ci}].id`,
						`Connector id \`${connector.id}\` collides with \`${priorId}\` after instance id normalization (\`${normalizedId}\`).`,
						'Give each candidate connector a distinct normalized instance id.'
					)
				);
			} else {
				seenConnectorInstances.set(normalizedId, connector.id);
			}
		}
		if (refusals.length > 0) return empty();

		return {
			ok: true,
			refusals: [],
			warnings,
			form: 'role-manifest',
			id: m.id,
			title: m.title,
			version: m.version,
			description: m.description,
			// Derive from actual directory bytes so any edit changes the digest fail-closed.
			bundleSha256,
			files: scanned.length,
			skills: m.skills,
			commands: m.commands,
			specialists: m.specialists.map((s) => ({
				id: s.id,
				title: s.title,
				description: s.description,
				instructions: s.instructions,
				tools: s.tools.map((t) => t.tool),
				...(s.input_schema !== undefined ? { input_schema: s.input_schema } : {}),
				...(s.budget !== undefined ? { budget: s.budget } : {}),
			})),
			pinnedSpecialists: m.specialists,
			candidateConnectors: m.candidateConnectors,
			suggestedToml: [],
		};
	}

	// Shape 2b: Role plugin source directory (`pack.toml`)
	const packTomlFile = byPath.get('pack.toml') as ScannedFile;
	const packTomlText = decodeUtf8Strict(packTomlFile, refusals);
	if (packTomlText === undefined) return empty();
	let packMeta: Record<string, unknown>;
	try {
		const raw = parseManifestToml(packTomlText);
		if (!isRecord(raw)) {
			refusals.push(packRefusal('pack.toml', '`pack.toml` must be a TOML table.'));
			return empty();
		}
		packMeta = raw;
	} catch (cause) {
		const { line, column } = cause as { line?: number; column?: number };
		refusals.push(
			packRefusal(
				'pack.toml',
				`\`pack.toml\` is not valid TOML${line ? ` at line ${line}, column ${column}` : ''}.`
			)
		);
		return empty();
	}

	const allowedMetaKeys = new Set(['pack_version', 'id', 'title', 'version', 'description']);
	for (const k of Object.keys(packMeta)) {
		if (!allowedMetaKeys.has(k)) {
			refusals.push(
				packRefusal(
					`pack.toml.${k}`,
					`Unexpected key \`${k}\` in \`pack.toml\`.`,
					'Allowed keys are `pack_version`, `id`, `title`, `version`, and `description`.'
				)
			);
		}
	}
	if (packMeta.pack_version !== 1) {
		refusals.push(packRefusal('pack.toml.pack_version', '`pack_version` must be 1.'));
	}
	const packId = packMeta.id;
	if (typeof packId !== 'string' || !PACK_ID_PATTERN.test(packId)) {
		refusals.push(packRefusal('pack.toml.id', '`id` must match ^[a-z][a-z0-9-]{0,31}$.'));
	} else if (isReservedPackId(packId)) {
		refusals.push(
			packRefusal(
				'pack.toml.id',
				`Pack id \`${packId}\` is a reserved shell domain or device name.`,
				'Choose a pack id that does not collide with a shell domain or reserved filename.'
			)
		);
	}
	const packTitle = validateSafeDisplay('pack.toml.title', packMeta.title, 80, refusals, true);
	const packVersion = packMeta.version;
	if (typeof packVersion !== 'string' || !PACK_SEMVER_PATTERN.test(packVersion)) {
		refusals.push(packRefusal('pack.toml.version', '`version` must be a valid semantic version.'));
	}
	const packDescription = validateSafeDisplay(
		'pack.toml.description',
		packMeta.description,
		500,
		refusals
	);

	// Check skills/<skill-id>/SKILL.md
	const skills: PackSkillV1[] = [];
	const skillFiles = scanned.filter((f) => /^skills\/[^/]+\/SKILL\.md$/.test(f.relPath));
	const anySkillDirEntries = scanned.some((f) => f.relPath.startsWith('skills/') && !f.isScript);
	if (anySkillDirEntries && skillFiles.length === 0) {
		refusals.push(
			packRefusal(
				'skills',
				'`skills/` directory must contain 1..16 `skills/<skill-id>/SKILL.md` entries.'
			)
		);
	}
	if (skillFiles.length > PACK_LIMITS_V1.maxSkills) {
		refusals.push(
			packRefusal('skills', `At most ${PACK_LIMITS_V1.maxSkills} skills are allowed per pack.`)
		);
	}
	let totalSkillBytes = 0;
	for (const file of skillFiles) {
		const skillId = file.relPath.split('/')[1] as string;
		if (!PACK_ID_PATTERN.test(skillId)) {
			refusals.push(
				packRefusal(
					file.relPath,
					`Skill directory \`${skillId}\` must match ^[a-z][a-z0-9-]{0,31}$.`
				)
			);
			continue;
		}
		const text = decodeUtf8Strict(file, refusals);
		if (text === undefined) continue;
		const fm = parseMarkdownFrontmatter(text);
		if (!fm.ok) {
			refusals.push(packRefusal(file.relPath, fm.message));
			continue;
		}
		checkNoScriptRef(file.relPath, fm.body, fm.data, refusals);
		if (fm.data.name !== undefined && fm.data.name !== skillId) {
			refusals.push(
				packRefusal(
					`${file.relPath}.name`,
					`Skill \`name\` (\`${String(fm.data.name)}\`) must match directory \`${skillId}\`.`
				)
			);
		}
		const title = validateSafeDisplay(
			`${file.relPath}.title`,
			!Object.hasOwn(fm.data, 'title') || fm.data.title === undefined ? skillId : fm.data.title,
			80,
			refusals
		);
		const desc = validateSafeDisplay(
			`${file.relPath}.description`,
			fm.data.description,
			500,
			refusals
		);
		if (BODY_FORBIDDEN.test(fm.body)) {
			refusals.push(
				packRefusal(file.relPath, 'Skill body contains forbidden control/bidi characters.')
			);
		}
		const bytes = byteLength(fm.body);
		if (bytes > PACK_LIMITS_V1.maxSkillBytes) {
			refusals.push(
				packRefusal(
					file.relPath,
					`Skill body (${bytes} bytes) exceeds ${PACK_LIMITS_V1.maxSkillBytes} bytes (16 KiB).`
				)
			);
		}
		totalSkillBytes += bytes;
		if (title && desc) {
			skills.push({ id: skillId, title, description: desc, body: fm.body });
		}
	}
	if (totalSkillBytes > PACK_LIMITS_V1.maxSkillsTotalBytes) {
		refusals.push(
			packRefusal(
				'skills',
				`Total skills size (${totalSkillBytes} bytes) exceeds ${PACK_LIMITS_V1.maxSkillsTotalBytes} bytes (64 KiB).`
			)
		);
	}

	// Check commands/<command-id>.md
	const commands: PackCommandV1[] = [];
	const commandFiles = scanned.filter((f) => /^commands\/[^/]+\.md$/.test(f.relPath));
	if (commandFiles.length > PACK_LIMITS_V1.maxCommands) {
		refusals.push(
			packRefusal(
				'commands',
				`At most ${PACK_LIMITS_V1.maxCommands} commands are allowed per pack.`
			)
		);
	}
	for (const file of commandFiles) {
		const cmdId = (file.relPath.split('/')[1] as string).slice(0, -3);
		if (!PACK_ID_PATTERN.test(cmdId)) {
			refusals.push(
				packRefusal(
					file.relPath,
					`Command filename \`${cmdId}\` must match ^[a-z][a-z0-9-]{0,31}$.`
				)
			);
			continue;
		}
		const text = decodeUtf8Strict(file, refusals);
		if (text === undefined) continue;
		const fm = parseMarkdownFrontmatter(text);
		if (!fm.ok) {
			refusals.push(packRefusal(file.relPath, fm.message));
			continue;
		}
		checkNoScriptRef(file.relPath, fm.body, fm.data, refusals);
		if (fm.data.id !== undefined && fm.data.id !== cmdId) {
			refusals.push(
				packRefusal(
					`${file.relPath}.id`,
					`Command \`id\` (\`${String(fm.data.id)}\`) must match filename \`${cmdId}\`.`
				)
			);
		}
		const title = validateSafeDisplay(`${file.relPath}.title`, fm.data.title, 80, refusals);
		const desc = validateSafeDisplay(
			`${file.relPath}.description`,
			fm.data.description,
			500,
			refusals
		);
		if (
			fm.body.length < 1 ||
			byteLength(fm.body) > PACK_LIMITS_V1.maxCommandBytes ||
			BODY_FORBIDDEN.test(fm.body)
		) {
			refusals.push(
				packRefusal(
					file.relPath,
					`Command prompt body must be non-empty safe text of at most ${PACK_LIMITS_V1.maxCommandBytes} bytes (8 KiB).`
				)
			);
		}
		let parameters: PackCommandParameterV1[] | undefined;
		if (fm.data.parameters !== undefined) {
			if (
				!Array.isArray(fm.data.parameters) ||
				fm.data.parameters.length > PACK_LIMITS_V1.maxCommandParameters
			) {
				refusals.push(
					packRefusal(
						`${file.relPath}.parameters`,
						`Command \`parameters\` must be an array of at most ${PACK_LIMITS_V1.maxCommandParameters} entries.`
					)
				);
			} else {
				parameters = [];
				const seenParams = new Set<string>();
				for (const [pi, rawParam] of fm.data.parameters.entries()) {
					const pat = `${file.relPath}.parameters[${pi}]`;
					if (
						!isRecord(rawParam) ||
						typeof rawParam.name !== 'string' ||
						!PARAM_NAME.test(rawParam.name)
					) {
						refusals.push(packRefusal(pat, 'Command parameter must have a valid `name`.'));
						continue;
					}
					for (const extra of Object.keys(rawParam)) {
						if (!PARAM_KEYS.has(extra)) {
							refusals.push(
								packRefusal(`${pat}.${extra}`, `Unexpected key \`${extra}\` on command parameter.`)
							);
						}
					}
					if (seenParams.has(rawParam.name)) {
						refusals.push(packRefusal(pat, `Duplicate parameter \`${rawParam.name}\`.`));
						continue;
					}
					seenParams.add(rawParam.name);
					const pTitle =
						rawParam.title !== undefined
							? validateSafeDisplay(`${pat}.title`, rawParam.title, 80, refusals)
							: undefined;
					const pDesc =
						rawParam.description !== undefined
							? validateSafeDisplay(`${pat}.description`, rawParam.description, 300, refusals)
							: undefined;
					const pType =
						!Object.hasOwn(rawParam, 'type') || rawParam.type === undefined
							? 'string'
							: rawParam.type;
					if (pType !== 'string' && pType !== 'number' && pType !== 'boolean') {
						refusals.push(
							packRefusal(`${pat}.type`, 'Parameter type must be string, number or boolean.')
						);
						continue;
					}
					if (rawParam.required !== undefined && typeof rawParam.required !== 'boolean') {
						refusals.push(packRefusal(`${pat}.required`, 'Parameter `required` must be boolean.'));
						continue;
					}
					if (rawParam.default !== undefined && typeof rawParam.default !== pType) {
						refusals.push(packRefusal(`${pat}.default`, `Default must match type ${pType}.`));
						continue;
					}
					parameters.push({
						name: rawParam.name,
						...(pTitle !== undefined ? { title: pTitle } : {}),
						...(pDesc !== undefined ? { description: pDesc } : {}),
						type: pType,
						...(typeof rawParam.required === 'boolean' ? { required: rawParam.required } : {}),
						...(rawParam.default !== undefined
							? { default: rawParam.default as string | number | boolean }
							: {}),
					});
				}
			}
		}
		if (title && desc) {
			commands.push({
				id: cmdId,
				title,
				description: desc,
				...(parameters && parameters.length > 0 ? { parameters } : {}),
				template: fm.body,
			});
		}
	}

	// Check agents/<agent-id>.toml | agents/<agent-id>.md
	const specialists: ParsedPackSpecialist[] = [];
	const agentFiles = scanned.filter((f) => /^agents\/[^/]+\.(toml|md)$/.test(f.relPath));
	if (agentFiles.length > PACK_LIMITS_V1.maxSpecialists) {
		refusals.push(
			packRefusal(
				'agents',
				`At most ${PACK_LIMITS_V1.maxSpecialists} specialists are allowed per pack.`
			)
		);
	}
	const seenAgents = new Set<string>();
	for (const file of agentFiles) {
		const isToml = file.relPath.endsWith('.toml');
		const agentId = (file.relPath.split('/')[1] as string).slice(0, isToml ? -5 : -3);
		if (!PACK_ID_PATTERN.test(agentId) || agentId === 'copilot' || agentId === 'main') {
			refusals.push(
				packRefusal(
					file.relPath,
					`Specialist id \`${agentId}\` must match ^[a-z][a-z0-9-]{0,31}$ and not be reserved.`
				)
			);
			continue;
		}
		if (seenAgents.has(agentId)) {
			refusals.push(
				packRefusal(file.relPath, `Duplicate specialist id \`${agentId}\` across .toml and .md.`)
			);
			continue;
		}
		seenAgents.add(agentId);
		const text = decodeUtf8Strict(file, refusals);
		if (text === undefined) continue;
		let meta: Record<string, unknown>;
		let instructions: string;
		if (isToml) {
			try {
				const raw = parseManifestToml(text);
				if (!isRecord(raw)) {
					refusals.push(packRefusal(file.relPath, 'Specialist TOML must be a table.'));
					continue;
				}
				meta = raw;
				instructions = typeof raw.instructions === 'string' ? raw.instructions.trim() : '';
			} catch {
				refusals.push(packRefusal(file.relPath, `\`${file.relPath}\` is not valid TOML.`));
				continue;
			}
		} else {
			const fm = parseMarkdownFrontmatter(text);
			if (!fm.ok) {
				refusals.push(packRefusal(file.relPath, fm.message));
				continue;
			}
			meta = fm.data;
			instructions = fm.body;
		}
		checkNoScriptRef(file.relPath, instructions, meta, refusals);
		if (meta.id !== undefined && meta.id !== agentId) {
			refusals.push(
				packRefusal(
					`${file.relPath}.id`,
					`Specialist \`id\` (\`${String(meta.id)}\`) must match filename \`${agentId}\`.`
				)
			);
		}
		const title = validateSafeDisplay(`${file.relPath}.title`, meta.title, 80, refusals);
		const desc = validateSafeDisplay(
			`${file.relPath}.description`,
			meta.description,
			500,
			refusals
		);
		if (
			instructions.length < 1 ||
			byteLength(instructions) > PACK_LIMITS_V1.maxSpecialistInstructionsBytes ||
			BODY_FORBIDDEN.test(instructions)
		) {
			refusals.push(
				packRefusal(
					`${file.relPath}.instructions`,
					`Specialist instructions must be non-empty safe text of at most ${PACK_LIMITS_V1.maxSpecialistInstructionsBytes} bytes (8 KiB).`
				)
			);
		}
		const tools: string[] = [];
		if (
			!Array.isArray(meta.tools) ||
			meta.tools.length < 1 ||
			meta.tools.length > PACK_LIMITS_V1.maxSpecialistTools
		) {
			refusals.push(
				packRefusal(
					`${file.relPath}.tools`,
					`Specialist \`tools\` must list 1..${PACK_LIMITS_V1.maxSpecialistTools} explicit command names.`
				)
			);
		} else {
			const seenTools = new Set<string>();
			for (const [ti, rawTool] of meta.tools.entries()) {
				const valid = validateSpecialistToolSyntax(
					`${file.relPath}.tools[${ti}]`,
					rawTool,
					refusals
				);
				if (valid) {
					if (seenTools.has(valid)) {
						refusals.push(
							packRefusal(`${file.relPath}.tools[${ti}]`, `Duplicate tool \`${valid}\`.`)
						);
					} else {
						seenTools.add(valid);
						tools.push(valid);
					}
				}
			}
		}
		const inputSchema =
			meta.input_schema !== undefined
				? validateSpecialistInputSchema(`${file.relPath}.input_schema`, meta.input_schema, refusals)
				: undefined;
		const budget = parseBudget(meta.budget, `${file.relPath}.budget`, refusals);
		if (title && desc) {
			specialists.push({
				id: agentId,
				title,
				description: desc,
				instructions,
				tools,
				...(inputSchema !== undefined ? { input_schema: inputSchema } : {}),
				...(budget !== undefined ? { budget } : {}),
			});
		}
	}

	// Optional `.mcp.json` (inspected only, never executed, never auto-mounted)
	let candidateConnectors: CandidateConnectorV1[] = [];
	let suggestedToml: string[] = [];
	const mcpFile = byPath.get('.mcp.json');
	if (mcpFile) {
		const parsedMcp = parseMcpJson(mcpFile, refusals);
		candidateConnectors = parsedMcp.connectors;
		suggestedToml = parsedMcp.suggestedToml;
	}

	// Verify UTF-8 on other non-script files and reject loose scripts outside scripts/
	for (const file of scanned) {
		if (file.isScript) continue;
		if (
			file.relPath === 'pack.toml' ||
			file.relPath === '.mcp.json' ||
			/^skills\/[^/]+\/SKILL\.md$/.test(file.relPath) ||
			/^commands\/[^/]+\.md$/.test(file.relPath) ||
			/^agents\/[^/]+\.(toml|md)$/.test(file.relPath)
		) {
			continue;
		}
		if (SCRIPT_EXT_RE.test(file.relPath)) {
			refusals.push(
				packRefusal(
					file.relPath,
					`Script or executable \`${file.relPath}\` is not allowed outside \`skills/*/scripts/\`.`
				)
			);
			continue;
		}
		decodeUtf8Strict(file, refusals);
	}

	if (refusals.length > 0) return empty();

	return {
		ok: true,
		refusals: [],
		warnings,
		form: 'role-source',
		id: packId as string,
		title: packTitle as string,
		version: packVersion as string,
		description: packDescription as string,
		bundleSha256,
		files: scanned.length,
		skills,
		commands,
		specialists,
		candidateConnectors,
		suggestedToml,
	};
}

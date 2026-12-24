/**
 * @fileoverview Stage-B reader for sanitized `packs/<id>/pack-manifest.json` (phase 5 specification, 9.6, T42).
 * Zero Ajv/Zod/Node dependencies so `late/` loads it in stage B without pulling validators or classic Zod into
 * `late` or first paint. Held equal to `schemas/pack-manifest.v1.json` by unit tests.
 */

import { SHELL_DOMAINS_V2 } from './catalogs.js';
import { saysShellName } from './shell-name.js';
import type {
	CandidateConnectorV1,
	PackCommandParameterV1,
	PackCommandV1,
	PackManifestV1,
	PackPinnedToolV1,
	PackSkillV1,
	PackSpecialistV1,
	Refusal,
	SpecialistBudgetV1,
} from './types.js';

export type PackRefusal = Refusal<'PACK_INVALID'>;

export type PackManifestRead =
	| { ok: true; manifest: PackManifestV1 }
	| { ok: false; refusals: PackRefusal[] };

/** Limits enforced on agent packs (phase 5 specification, 9.6). */
export const PACK_LIMITS_V1 = Object.freeze({
	maxFiles: 128,
	maxTotalBytes: 1_048_576,
	maxSkills: 16,
	maxSkillBytes: 16_384,
	maxSkillsTotalBytes: 65_536,
	maxCommands: 32,
	maxCommandBytes: 8_192,
	maxCommandParameters: 16,
	maxSpecialists: 16,
	maxSpecialistInstructionsBytes: 8_192,
	maxSpecialistTools: 124,
	maxSpecialistSchemaBytes: 16_384,
	maxSpecialistSchemaDepth: 6,
	maxCandidateConnectors: 32,
});

export const PACK_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const PACK_SEMVER_PATTERN =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const INSTANCE_ID_PATTERN = /^[a-z][a-z0-9]{0,31}$/;
const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
const PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const DISPLAY_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u;
const BODY_FORBIDDEN = /(?:[\p{Cf}\p{Cs}\p{Bidi_Control}]|(?![\n\r\t])\p{Cc})/u;
const RESERVED_INPUT_FIELDS = ['sessionId', 'background'] as const;
const WINDOWS_RESERVED_PACK_ID = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Shell domains a pack specialist may NEVER declare (human, owner, auth, copilot, internal, shell, multi-segment). */
export const FORBIDDEN_SPECIALIST_DOMAINS: ReadonlySet<string> = new Set<string>([
	...SHELL_DOMAINS_V2,
	'shell',
	'auth',
	'copilot',
	'confirmation',
	'notification',
	'palette',
	'setting',
	'autonomy',
	'experiment',
	'member',
	'agent',
	'account',
	'session',
	'persona',
	'workspace',
	'project',
	'pack',
	'run',
	'limit',
	'trust',
	'storage',
]);

const ENCODER = new TextEncoder();
const byteLength = (text: string): number => ENCODER.encode(text).length;

/** Whether `id` is a reserved shell domain, Loam/AFD identifier, or Windows reserved device name (9.6). */
export function isReservedPackId(id: string): boolean {
	return (
		id === 'shell' ||
		id === 'loam' ||
		id === 'p' ||
		id === 'afd' ||
		id === 'packs' ||
		WINDOWS_RESERVED_PACK_ID.test(id) ||
		SHELL_DOMAINS_V2.includes(id)
	);
}

/** Whether `id` is a reserved Loam instance/app identifier (`shell`, `loam`, `p`). */
export function isReservedInstanceId(id: string): boolean {
	return id === 'shell' || id === 'loam' || id === 'p';
}

/**
 * Whether `tool` belongs to a forbidden shell/privileged domain, checking canonical multi-segment
 * domains such as `view-state` (`view-state-set`) as well as single-segment domains.
 */
export function isForbiddenSpecialistTool(tool: string): boolean {
	for (const domain of FORBIDDEN_SPECIALIST_DOMAINS) {
		if (tool.startsWith(`${domain}-`)) return true;
	}
	return false;
}

const MAX_SCHEMA_WALK_NODES = 4_096;

/** Resolve an internal JSON Pointer (`#/...`) against `root`, returning `undefined` if missing. */
function resolveLocalJsonPointer(root: Record<string, unknown>, ref: string): unknown {
	if (ref === '#') return root;
	if (!ref.startsWith('#/')) return undefined;
	let current: unknown = root;
	for (const segment of ref.slice(2).split('/')) {
		if (typeof current !== 'object' || current === null) return undefined;
		const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
		if (Array.isArray(current)) {
			const idx = Number(key);
			if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
			current = current[idx];
		} else {
			const rec = current as Record<string, unknown>;
			if (!Object.hasOwn(rec, key)) return undefined;
			current = rec[key];
		}
	}
	return current;
}

/**
 * Walk root properties, `allOf`/`oneOf`/`anyOf`/`not`/`if`/`then`/`else`/`dependentSchemas`, and
 * internal `$ref` pointers (`#/$defs/...`, `#/definitions/...`, `#/...`) using a visited-object set
 * with no silent depth truncation, failing closed if the node visit budget is ever exceeded.
 */
export function findReservedInputFields(
	schema: Record<string, unknown>,
	rootPointer = ''
): Array<{ field: string; pointer: string }> {
	const found: Array<{ field: string; pointer: string }> = [];
	const seen = new Set<string>();
	const visitedNodes = new Set<object>();
	let budgetExceeded = false;
	const joinPtr = (base: string, seg: string): string => (base ? `${base}.${seg}` : seg);
	const walk = (node: unknown, pointer: string): void => {
		if (!isRecord(node) || budgetExceeded) return;
		if (visitedNodes.has(node)) return;
		if (visitedNodes.size >= MAX_SCHEMA_WALK_NODES) {
			budgetExceeded = true;
			found.push({
				field: 'schema-budget-exceeded',
				pointer: pointer || rootPointer || 'input_schema',
			});
			return;
		}
		visitedNodes.add(node);
		if (isRecord(node.properties)) {
			for (const reserved of RESERVED_INPUT_FIELDS) {
				if (Object.hasOwn(node.properties, reserved) && !seen.has(reserved)) {
					seen.add(reserved);
					found.push({
						field: reserved,
						pointer: joinPtr(pointer, `properties.${reserved}`),
					});
				}
			}
		}
		if (Array.isArray(node.required)) {
			for (const reserved of RESERVED_INPUT_FIELDS) {
				if (node.required.includes(reserved) && !seen.has(reserved)) {
					seen.add(reserved);
					found.push({
						field: reserved,
						pointer: joinPtr(pointer, `required.${reserved}`),
					});
				}
			}
		}
		for (const combinator of ['allOf', 'oneOf', 'anyOf'] as const) {
			const branches = node[combinator];
			if (!Array.isArray(branches)) continue;
			branches.forEach((branch, branchIndex) => {
				walk(branch, joinPtr(pointer, `${combinator}[${branchIndex}]`));
			});
		}
		for (const keyword of ['not', 'if', 'then', 'else'] as const) {
			if (isRecord(node[keyword])) {
				walk(node[keyword], joinPtr(pointer, keyword));
			}
		}
		if (isRecord(node.dependentSchemas)) {
			for (const [depKey, depSchema] of Object.entries(node.dependentSchemas)) {
				walk(depSchema, joinPtr(pointer, `dependentSchemas.${depKey}`));
			}
		}
		if (typeof node.$ref === 'string' && node.$ref.startsWith('#')) {
			const target = resolveLocalJsonPointer(schema, node.$ref);
			if (isRecord(target)) {
				const refPath = node.$ref === '#' ? '' : node.$ref.slice(2).replaceAll('/', '.');
				walk(target, refPath ? joinPtr(rootPointer, refPath) : rootPointer);
			}
		}
	};
	walk(schema, rootPointer);
	return found;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
	return Object.keys(obj).filter((key) => !allowed.has(key));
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

const TOP_KEYS = new Set([
	'pack_version',
	'id',
	'title',
	'version',
	'description',
	'bundleSha256',
	'skills',
	'commands',
	'specialists',
	'candidateConnectors',
]);
const SKILL_KEYS = new Set(['id', 'title', 'description', 'body']);
const COMMAND_KEYS = new Set(['id', 'title', 'description', 'parameters', 'template']);
const PARAM_KEYS = new Set(['name', 'title', 'description', 'type', 'required', 'default']);
const SPECIALIST_KEYS = new Set([
	'id',
	'title',
	'description',
	'instructions',
	'tools',
	'input_schema',
	'budget',
]);
const PINNED_TOOL_KEYS = new Set(['tool', 'instance', 'app']);
const BUDGET_KEYS = new Set(['calls', 'rounds', 'inputTokens', 'outputTokens', 'seconds']);
const CONNECTOR_KEYS = new Set(['id', 'transport', 'status', 'mountedInstance']);

/** Validate and normalize a stage-B `packs/<id>/pack-manifest.json` object, failing closed on any violation. */
export function readPackManifest(json: unknown): PackManifestRead {
	const refusals: PackRefusal[] = [];
	const refuse = (key: string, message: string, suggestion = 'Re-run `loam deployment write`.') => {
		refusals.push({ code: 'PACK_INVALID', key, message, suggestion });
	};
	if (!isRecord(json)) {
		refuse('', 'Pack manifest must be a JSON object.');
		return { ok: false, refusals };
	}
	for (const extra of hasOnlyKeys(json, TOP_KEYS)) {
		refuse(extra, `Unexpected key \`${extra}\` in pack manifest.`);
	}
	if (json.pack_version !== 1) {
		refuse('pack_version', '`pack_version` must be 1.');
	}
	if (typeof json.id !== 'string' || !PACK_ID_PATTERN.test(json.id)) {
		refuse('id', '`id` must match ^[a-z][a-z0-9-]{0,31}$.');
	} else if (isReservedPackId(json.id)) {
		refuse('id', `Pack id \`${json.id}\` is a reserved shell domain.`);
	}
	if (
		typeof json.title !== 'string' ||
		json.title.length < 1 ||
		json.title.length > 80 ||
		DISPLAY_FORBIDDEN.test(json.title) ||
		saysShellName(json.title)
	) {
		refuse('title', '`title` must be 1..80 safe characters and must not say "Loam".');
	}
	if (typeof json.version !== 'string' || !PACK_SEMVER_PATTERN.test(json.version)) {
		refuse('version', '`version` must be a valid semantic version.');
	}
	if (
		typeof json.description !== 'string' ||
		json.description.length < 1 ||
		json.description.length > 500 ||
		DISPLAY_FORBIDDEN.test(json.description)
	) {
		refuse('description', '`description` must be 1..500 safe characters.');
	}
	if (typeof json.bundleSha256 !== 'string' || !SHA256_PATTERN.test(json.bundleSha256)) {
		refuse('bundleSha256', '`bundleSha256` must be a 64-character lowercase hex SHA-256 digest.');
	}

	// Skills
	const skills: PackSkillV1[] = [];
	if (!Array.isArray(json.skills)) {
		refuse('skills', '`skills` must be an array.');
	} else {
		if (json.skills.length > PACK_LIMITS_V1.maxSkills) {
			refuse('skills', `At most ${PACK_LIMITS_V1.maxSkills} skills are allowed per pack.`);
		}
		const seenSkills = new Set<string>();
		let totalSkillBytes = 0;
		json.skills.forEach((raw, i) => {
			const at = `skills[${i}]`;
			if (!isRecord(raw)) {
				refuse(at, 'Skill entry must be an object.');
				return;
			}
			for (const extra of hasOnlyKeys(raw, SKILL_KEYS)) {
				refuse(`${at}.${extra}`, `Unexpected key \`${extra}\` on skill.`);
			}
			if (typeof raw.id !== 'string' || !PACK_ID_PATTERN.test(raw.id)) {
				refuse(`${at}.id`, 'Skill `id` must match ^[a-z][a-z0-9-]{0,31}$.');
			} else if (seenSkills.has(raw.id)) {
				refuse(`${at}.id`, `Duplicate skill id \`${raw.id}\`.`);
			} else {
				seenSkills.add(raw.id);
			}
			if (
				typeof raw.title !== 'string' ||
				raw.title.length < 1 ||
				raw.title.length > 80 ||
				DISPLAY_FORBIDDEN.test(raw.title)
			) {
				refuse(`${at}.title`, 'Skill `title` must be 1..80 safe characters.');
			}
			if (
				typeof raw.description !== 'string' ||
				raw.description.length < 1 ||
				raw.description.length > 500 ||
				DISPLAY_FORBIDDEN.test(raw.description)
			) {
				refuse(`${at}.description`, 'Skill `description` must be 1..500 safe characters.');
			}
			if (typeof raw.body !== 'string' || BODY_FORBIDDEN.test(raw.body)) {
				refuse(`${at}.body`, 'Skill `body` must be a safe string.');
			} else {
				const bytes = byteLength(raw.body);
				if (bytes > PACK_LIMITS_V1.maxSkillBytes) {
					refuse(`${at}.body`, `Skill body exceeds ${PACK_LIMITS_V1.maxSkillBytes} bytes.`);
				}
				totalSkillBytes += bytes;
			}
			skills.push(raw as unknown as PackSkillV1);
		});
		if (totalSkillBytes > PACK_LIMITS_V1.maxSkillsTotalBytes) {
			refuse(
				'skills',
				`Total skills body size (${totalSkillBytes} bytes) exceeds ${PACK_LIMITS_V1.maxSkillsTotalBytes} bytes.`
			);
		}
	}

	// Commands
	const commands: PackCommandV1[] = [];
	if (!Array.isArray(json.commands)) {
		refuse('commands', '`commands` must be an array.');
	} else {
		if (json.commands.length > PACK_LIMITS_V1.maxCommands) {
			refuse('commands', `At most ${PACK_LIMITS_V1.maxCommands} commands are allowed per pack.`);
		}
		const seenCommands = new Set<string>();
		json.commands.forEach((raw, i) => {
			const at = `commands[${i}]`;
			if (!isRecord(raw)) {
				refuse(at, 'Command entry must be an object.');
				return;
			}
			for (const extra of hasOnlyKeys(raw, COMMAND_KEYS)) {
				refuse(`${at}.${extra}`, `Unexpected key \`${extra}\` on command.`);
			}
			if (typeof raw.id !== 'string' || !PACK_ID_PATTERN.test(raw.id)) {
				refuse(`${at}.id`, 'Command `id` must match ^[a-z][a-z0-9-]{0,31}$.');
			} else if (seenCommands.has(raw.id)) {
				refuse(`${at}.id`, `Duplicate command id \`${raw.id}\`.`);
			} else {
				seenCommands.add(raw.id);
			}
			if (
				typeof raw.title !== 'string' ||
				raw.title.length < 1 ||
				raw.title.length > 80 ||
				DISPLAY_FORBIDDEN.test(raw.title)
			) {
				refuse(`${at}.title`, 'Command `title` must be 1..80 safe characters.');
			}
			if (
				typeof raw.description !== 'string' ||
				raw.description.length < 1 ||
				raw.description.length > 500 ||
				DISPLAY_FORBIDDEN.test(raw.description)
			) {
				refuse(`${at}.description`, 'Command `description` must be 1..500 safe characters.');
			}
			if (
				typeof raw.template !== 'string' ||
				raw.template.length < 1 ||
				byteLength(raw.template) > PACK_LIMITS_V1.maxCommandBytes ||
				BODY_FORBIDDEN.test(raw.template)
			) {
				refuse(
					`${at}.template`,
					`Command \`template\` must be a non-empty safe string of at most ${PACK_LIMITS_V1.maxCommandBytes} bytes.`
				);
			}
			if (raw.parameters !== undefined) {
				if (
					!Array.isArray(raw.parameters) ||
					raw.parameters.length > PACK_LIMITS_V1.maxCommandParameters
				) {
					refuse(
						`${at}.parameters`,
						`Command \`parameters\` must be an array of at most ${PACK_LIMITS_V1.maxCommandParameters} items.`
					);
				} else {
					const seenParams = new Set<string>();
					raw.parameters.forEach((param, p) => {
						const pat = `${at}.parameters[${p}]`;
						if (!isRecord(param)) {
							refuse(pat, 'Command parameter must be an object.');
							return;
						}
						for (const extra of hasOnlyKeys(param, PARAM_KEYS)) {
							refuse(`${pat}.${extra}`, `Unexpected key \`${extra}\` on parameter.`);
						}
						if (typeof param.name !== 'string' || !PARAM_NAME_PATTERN.test(param.name)) {
							refuse(`${pat}.name`, 'Parameter `name` must be a valid identifier.');
						} else if (seenParams.has(param.name)) {
							refuse(`${pat}.name`, `Duplicate parameter \`${param.name}\`.`);
						} else {
							seenParams.add(param.name);
						}
						if (
							param.title !== undefined &&
							(typeof param.title !== 'string' ||
								param.title.length < 1 ||
								param.title.length > 80 ||
								DISPLAY_FORBIDDEN.test(param.title))
						) {
							refuse(`${pat}.title`, 'Parameter `title` must be 1..80 safe characters.');
						}
						if (
							param.description !== undefined &&
							(typeof param.description !== 'string' ||
								param.description.length < 1 ||
								param.description.length > 300 ||
								DISPLAY_FORBIDDEN.test(param.description))
						) {
							refuse(
								`${pat}.description`,
								'Parameter `description` must be 1..300 safe characters.'
							);
						}
						if (
							param.type !== undefined &&
							param.type !== 'string' &&
							param.type !== 'number' &&
							param.type !== 'boolean'
						) {
							refuse(`${pat}.type`, 'Parameter `type` must be string, number or boolean.');
						}
						if (param.required !== undefined && typeof param.required !== 'boolean') {
							refuse(`${pat}.required`, 'Parameter `required` must be boolean.');
						}
						if (param.default !== undefined) {
							const expectedType = param.type === undefined ? 'string' : param.type;
							if (
								(expectedType === 'string' ||
									expectedType === 'number' ||
									expectedType === 'boolean') &&
								typeof param.default !== expectedType
							) {
								refuse(`${pat}.default`, `Parameter \`default\` must match type ${expectedType}.`);
							}
						}
					});
				}
			}
			commands.push(raw as unknown as PackCommandV1);
		});
	}

	// Specialists
	const specialists: PackSpecialistV1[] = [];
	if (!Array.isArray(json.specialists)) {
		refuse('specialists', '`specialists` must be an array.');
	} else {
		if (json.specialists.length > PACK_LIMITS_V1.maxSpecialists) {
			refuse(
				'specialists',
				`At most ${PACK_LIMITS_V1.maxSpecialists} specialists are allowed per pack.`
			);
		}
		const seenSpec = new Set<string>();
		json.specialists.forEach((raw, i) => {
			const at = `specialists[${i}]`;
			if (!isRecord(raw)) {
				refuse(at, 'Specialist entry must be an object.');
				return;
			}
			for (const extra of hasOnlyKeys(raw, SPECIALIST_KEYS)) {
				refuse(`${at}.${extra}`, `Unexpected key \`${extra}\` on specialist.`);
			}
			if (
				typeof raw.id !== 'string' ||
				!PACK_ID_PATTERN.test(raw.id) ||
				raw.id === 'copilot' ||
				raw.id === 'main'
			) {
				refuse(
					`${at}.id`,
					'Specialist `id` must match ^[a-z][a-z0-9-]{0,31}$ and not be reserved.'
				);
			} else if (seenSpec.has(raw.id)) {
				refuse(`${at}.id`, `Duplicate specialist id \`${raw.id}\`.`);
			} else {
				seenSpec.add(raw.id);
			}
			if (
				typeof raw.title !== 'string' ||
				raw.title.length < 1 ||
				raw.title.length > 80 ||
				DISPLAY_FORBIDDEN.test(raw.title)
			) {
				refuse(`${at}.title`, 'Specialist `title` must be 1..80 safe characters.');
			}
			if (
				typeof raw.description !== 'string' ||
				raw.description.length < 1 ||
				raw.description.length > 500 ||
				DISPLAY_FORBIDDEN.test(raw.description)
			) {
				refuse(`${at}.description`, 'Specialist `description` must be 1..500 safe characters.');
			}
			if (
				typeof raw.instructions !== 'string' ||
				raw.instructions.length < 1 ||
				byteLength(raw.instructions) > PACK_LIMITS_V1.maxSpecialistInstructionsBytes ||
				BODY_FORBIDDEN.test(raw.instructions)
			) {
				refuse(
					`${at}.instructions`,
					`Specialist \`instructions\` must be a non-empty safe string of at most ${PACK_LIMITS_V1.maxSpecialistInstructionsBytes} bytes.`
				);
			}
			if (!Array.isArray(raw.tools) || raw.tools.length > PACK_LIMITS_V1.maxSpecialistTools) {
				refuse(
					`${at}.tools`,
					`Specialist \`tools\` must be an array of at most ${PACK_LIMITS_V1.maxSpecialistTools} pinned entries.`
				);
			} else {
				const seenTools = new Set<string>();
				raw.tools.forEach((pin, t) => {
					const tat = `${at}.tools[${t}]`;
					if (!isRecord(pin)) {
						refuse(tat, 'Pinned tool must be an object { tool, instance, app }.');
						return;
					}
					for (const extra of hasOnlyKeys(pin, PINNED_TOOL_KEYS)) {
						refuse(`${tat}.${extra}`, `Unexpected key \`${extra}\` on pinned tool.`);
					}
					if (typeof pin.tool !== 'string' || !COMMAND_NAME_PATTERN.test(pin.tool)) {
						refuse(`${tat}.tool`, 'Pinned `tool` must be a valid domain-action command name.');
					} else if (isForbiddenSpecialistTool(pin.tool)) {
						refuse(
							`${tat}.tool`,
							`Pinned \`tool\` \`${pin.tool}\` belongs to a forbidden shell or privileged domain.`
						);
					} else if (seenTools.has(pin.tool)) {
						refuse(`${tat}.tool`, `Duplicate pinned tool \`${pin.tool}\`.`);
					} else {
						seenTools.add(pin.tool);
					}
					if (
						typeof pin.instance !== 'string' ||
						!INSTANCE_ID_PATTERN.test(pin.instance) ||
						isReservedInstanceId(pin.instance)
					) {
						refuse(
							`${tat}.instance`,
							'Pinned `instance` must be a valid non-reserved instance id.'
						);
					}
					if (
						typeof pin.app !== 'string' ||
						!INSTANCE_ID_PATTERN.test(pin.app) ||
						isReservedInstanceId(pin.app)
					) {
						refuse(`${tat}.app`, 'Pinned `app` must be a valid non-reserved app id.');
					}
				});
			}
			if (raw.input_schema !== undefined) {
				if (!isRecord(raw.input_schema)) {
					refuse(`${at}.input_schema`, 'Specialist `input_schema` must be a JSON Schema object.');
				} else {
					if (raw.input_schema.type !== 'object') {
						refuse(
							`${at}.input_schema`,
							'Specialist `input_schema` must declare `type: "object"` at its root.'
						);
					}
					const serialized = JSON.stringify(raw.input_schema);
					if (byteLength(serialized) > PACK_LIMITS_V1.maxSpecialistSchemaBytes) {
						refuse(
							`${at}.input_schema`,
							`Specialist \`input_schema\` exceeds ${PACK_LIMITS_V1.maxSpecialistSchemaBytes} bytes.`
						);
					}
					if (schemaDepth(raw.input_schema) > PACK_LIMITS_V1.maxSpecialistSchemaDepth) {
						refuse(
							`${at}.input_schema`,
							`Specialist \`input_schema\` exceeds depth ${PACK_LIMITS_V1.maxSpecialistSchemaDepth}.`
						);
					}
					for (const hit of findReservedInputFields(raw.input_schema, `${at}.input_schema`)) {
						refuse(
							hit.pointer,
							`Specialist \`input_schema\` must not declare reserved field \`${hit.field}\`.`
						);
					}
				}
			}
			if (raw.budget !== undefined) {
				validateBudget(raw.budget, `${at}.budget`, refuse);
			}
			specialists.push(raw as unknown as PackSpecialistV1);
		});
	}

	// Candidate connectors (strictly 4-field CandidateConnectorV1)
	const candidateConnectors: CandidateConnectorV1[] = [];
	if (!Array.isArray(json.candidateConnectors)) {
		refuse('candidateConnectors', '`candidateConnectors` must be an array.');
	} else {
		if (json.candidateConnectors.length > PACK_LIMITS_V1.maxCandidateConnectors) {
			refuse(
				'candidateConnectors',
				`At most ${PACK_LIMITS_V1.maxCandidateConnectors} candidate connectors are allowed.`
			);
		}
		const seenConnectors = new Set<string>();
		json.candidateConnectors.forEach((raw, i) => {
			const at = `candidateConnectors[${i}]`;
			if (!isRecord(raw)) {
				refuse(at, 'Candidate connector must be an object.');
				return;
			}
			for (const extra of hasOnlyKeys(raw, CONNECTOR_KEYS)) {
				refuse(
					`${at}.${extra}`,
					`Unexpected key \`${extra}\` on candidate connector (only id, transport, status, mountedInstance allowed).`
				);
			}
			if (typeof raw.id !== 'string' || !PACK_ID_PATTERN.test(raw.id)) {
				refuse(`${at}.id`, 'Connector `id` must match ^[a-z][a-z0-9-]{0,31}$.');
			} else if (seenConnectors.has(raw.id)) {
				refuse(`${at}.id`, `Duplicate connector id \`${raw.id}\`.`);
			} else {
				seenConnectors.add(raw.id);
			}
			if (raw.transport !== 'stdio' && raw.transport !== 'http') {
				refuse(`${at}.transport`, 'Connector `transport` must be "stdio" or "http".');
			}
			if (raw.status !== 'candidate' && raw.status !== 'mounted') {
				refuse(`${at}.status`, 'Connector `status` must be "candidate" or "mounted".');
			}
			if (raw.status === 'mounted') {
				if (
					typeof raw.mountedInstance !== 'string' ||
					!INSTANCE_ID_PATTERN.test(raw.mountedInstance) ||
					isReservedInstanceId(raw.mountedInstance)
				) {
					refuse(
						`${at}.mountedInstance`,
						'Mounted connector must carry a valid non-reserved `mountedInstance` id.'
					);
				}
			} else if (raw.mountedInstance !== undefined) {
				refuse(
					`${at}.mountedInstance`,
					'Candidate connector with status "candidate" must not set `mountedInstance`.'
				);
			}
			candidateConnectors.push(raw as unknown as CandidateConnectorV1);
		});
	}

	if (refusals.length > 0) return { ok: false, refusals };
	return {
		ok: true,
		manifest: {
			pack_version: 1,
			id: json.id as string,
			title: json.title as string,
			version: json.version as string,
			description: json.description as string,
			bundleSha256: json.bundleSha256 as string,
			skills,
			commands,
			specialists,
			candidateConnectors,
		},
	};
}

function validateBudget(
	raw: unknown,
	at: string,
	refuse: (key: string, message: string, suggestion?: string) => void
): void {
	if (!isRecord(raw)) {
		refuse(at, 'Specialist `budget` must be an object.');
		return;
	}
	for (const extra of hasOnlyKeys(raw, BUDGET_KEYS)) {
		refuse(`${at}.${extra}`, `Unexpected key \`${extra}\` in specialist budget.`);
	}
	const bounds: ReadonlyArray<[keyof SpecialistBudgetV1, number, number]> = [
		['calls', 1, 200],
		['rounds', 1, 50],
		['inputTokens', 1_000, 4_000_000],
		['outputTokens', 256, 131_072],
		['seconds', 5, 1_800],
	];
	for (const [key, min, max] of bounds) {
		const value = raw[key];
		if (value === undefined) continue;
		if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
			refuse(`${at}.${key}`, `Specialist budget \`${key}\` must be an integer in ${min}..${max}.`);
		}
	}
}

export type {
	CandidateConnectorV1,
	PackCommandParameterV1,
	PackCommandV1,
	PackManifestV1,
	PackPinnedToolV1,
	PackSkillV1,
	PackSpecialistV1,
};

/**
 * @fileoverview The shell's own settings sections (phase 4 specification, 3.7): `loam.appearance` (3.6) and
 * `loam.documents` (A-P2-2) from step 1; `loam.rail`, `loam.keybindings` and `loam.notifications` from step 2, whose
 * three list keys use shapes an app cannot declare (an array of objects, and arrays of free instance ids), each checked
 * here and rendered by a named custom editor. `loam.limits` is step 10's; `loam.autonomy` and `loam.experiments` are
 * written only by their own commands (`SETTING_USE_AUTONOMY`), and join the tree with steps 8 and 9. `loam.limits` is
 * step 10's: section 11's five keys, workspace only, whose bounds hold each other.
 */

import type { SettingSectionV1 } from '@lushly-dev/loam-manifest';
import type { KeybindingOverrideV1 } from '../keybindings.js';
import { QUARTER_ORDER, quarterProblem } from './limit-commands.js';
import type { KnownSectionV1, ShellKeyCheckV1 } from './setting-rules.js';

/**
 * `APPEARANCE_THEMES` and `APPEARANCE_DENSITIES`, as literals: imported, first paint's `appearance` module would be
 * parted into a chunk of its own, shared with this one (phase 3 specification, 13). A unit holds them equal.
 */
export const THEMES = ['system', 'light', 'dark', 'high-contrast', 'high-contrast-dark'];
export const DENSITIES = ['comfortable', 'compact'];

/** The full ids `setting-*` refuses, since only their own commands write them (`SETTING_USE_AUTONOMY`). */
export const OWN_COMMAND_SECTIONS: Readonly<Record<string, string>> = Object.freeze({
	'loam.autonomy': 'autonomy-set',
	'loam.experiments': 'experiment-enable',
});

/** `loam.appearance`, a person-level shell section (3.6): `appearance-*` read and write its two keys. */
export const APPEARANCE_SECTION: SettingSectionV1 = Object.freeze({
	id: 'appearance',
	title: 'Appearance',
	description: 'The theme and density the shell paints with, yours on every project.',
	levels: ['person'],
	schema: {
		type: 'object',
		properties: {
			theme: {
				type: 'string',
				title: 'Theme',
				enum: THEMES,
				enumTitles: ['System', 'Light', 'Dark', 'High contrast', 'High contrast dark'],
				default: 'system',
			},
			density: {
				type: 'string',
				title: 'Density',
				enum: DENSITIES,
				enumTitles: ['Comfortable', 'Compact'],
				default: 'comfortable',
			},
		},
		additionalProperties: false,
	},
}) as SettingSectionV1;

/** `loam.documents`, a workspace section (A-P2-2): its `trashDays` is written through to `WorkspaceV1.trashDays`. */
export const DOCUMENTS_SECTION: SettingSectionV1 = Object.freeze({
	id: 'documents',
	title: 'Documents',
	description: 'How long the trash keeps a document before it is deleted for good.',
	levels: ['workspace'],
	schema: {
		type: 'object',
		properties: {
			trashDays: {
				type: 'integer',
				title: 'Days in the trash',
				description: 'From 1 to 365 days.',
				minimum: 1,
				maximum: 365,
				default: 30,
			},
		},
		additionalProperties: false,
	},
}) as SettingSectionV1;

/**
 * `loam.limits`, a workspace section an owner writes (section 11; 3.7): its defaults and bounds, which `limits.ts`
 * enforces from boot with the same defaults (a unit holds them equal).
 */
export const LIMITS_SECTION: SettingSectionV1 = Object.freeze({
	id: 'limits',
	title: 'Limits',
	description:
		'How much one app may send, store and call. Each bounds one call or one store, never the journal’s total.',
	levels: ['workspace'],
	schema: {
		type: 'object',
		properties: {
			messageBytes: {
				type: 'integer',
				title: 'Largest message from a view, in bytes',
				description: 'A larger message is dropped, and the view is told. From 65,536 to 8,388,608.',
				minimum: 65_536,
				maximum: 8_388_608,
				default: 1_048_576,
			},
			inputBytes: {
				type: 'integer',
				title: 'Largest input of an app’s call, in bytes',
				description: 'At most a quarter of the largest journal entry. From 16,384 to 1,048,576.',
				minimum: 16_384,
				maximum: 1_048_576,
				default: 262_144,
			},
			callsPerSecond: {
				type: 'integer',
				title: 'Calls a second, per app',
				description: 'Each app may also make 200 at once. From 5 to 500.',
				minimum: 5,
				maximum: 500,
				default: 50,
			},
			storeBytes: {
				type: 'integer',
				title: 'Stored bytes, per app',
				description: 'A write past it is refused. From 1,048,576 to 268,435,456.',
				minimum: 1_048_576,
				maximum: 268_435_456,
				default: 26_214_400,
			},
			journalEntryBytes: {
				type: 'integer',
				title: 'Largest journal entry, in bytes',
				description:
					'A larger entry is kept truncated, and a replay stops there. From 262,144 to 4,194,304.',
				minimum: 262_144,
				maximum: 4_194_304,
				default: 1_048_576,
			},
		},
		additionalProperties: false,
	},
}) as SettingSectionV1;

/** The quarter rule (section 11), with the suggestion that names the order. */
const quarter = (values: Record<string, unknown>) => {
	const problem = quarterProblem(values);
	return problem ? { problem, suggestion: QUARTER_ORDER } : undefined;
};

/** Most items in each list key of the shell's (3.7): 64 instance ids, 64 overrides. */
export const SHELL_LIST_MAX = 64;

/** An instance id, as a deployment entry names one (phase 1 specification, 4.2). */
const INSTANCE = /^[a-z][a-z0-9]{0,31}$/;

/** Why `value` is not a list of distinct instance ids, or undefined. Free ids: an app disabled now may return. */
function instanceList(value: unknown): string | undefined {
	if (!Array.isArray(value)) return 'must be a list';
	if (value.length > SHELL_LIST_MAX) return `must hold at most ${SHELL_LIST_MAX} items`;
	if (!value.every((item) => typeof item === 'string' && INSTANCE.test(item)))
		return 'must hold only instance ids, such as notes';
	return new Set(value).size === value.length ? undefined : 'must not repeat an item';
}

/** A key's name in a chord: a capital letter, a digit, a function key or a named key. */
const CHORD_KEY =
	/^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Enter|Escape|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|[,./;=-])$/;
const MODIFIERS = ['Mod', 'Ctrl', 'Alt', 'Shift', 'Meta'];

/** Whether `chord` is one chord: its modifiers in {@link MODIFIERS}' order, each once, then one key, as `Mod+Shift+H`. */
export function isChord(chord: string): boolean {
	const parts = chord.split('+');
	const key = parts.pop() as string;
	let at = -1;
	for (const modifier of parts) {
		const index = MODIFIERS.indexOf(modifier);
		if (index <= at) return false;
		at = index;
	}
	return CHORD_KEY.test(key);
}

/**
 * The reserved chords (phase 0's seven and 8.4's Mod+Alt+P, and #5767's Mod+Alt+A), on which no sequence begins (8.1): `SHELL_KEYBINDINGS_V0`'s,
 * repeated so this chunk imports nothing of first paint (phase 3 specification, 13); a unit holds the two equal.
 */
export const RESERVED_CHORDS: readonly string[] = Object.freeze([
	'Mod+K',
	'Mod+B',
	'Mod+Alt+B',
	'Mod+J',
	'Mod+Alt+A',
	'F6',
	'Shift+F6',
	'Mod+S',
	'Mod+Alt+P',
]);

/** The parts a layout toggle's override names (8.1, R2). */
const LAYOUT_TARGETS: readonly string[] = ['sidebar', 'inspector', 'panel', 'agents'];
const TARGET_SUGGESTION =
	"Give a target only to section-open, a section, or layout-set, one of 'sidebar', 'inspector', 'panel' or 'agents'";

/** The chords no override binds (8.3): focus between parts, and Escape. */
export const OVERRIDE_RESERVED: readonly string[] = Object.freeze(['F6', 'Shift+F6', 'Escape']);

/** A command's name, as the registry holds one. */
const COMMAND = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * `loam.keybindings.overrides` (3.7, 8.3): up to 64 `{ command, target?, keys }`, `keys` one chord or two separated by a
 * space, or `null` to unbind, each binding once. The kernel's keybindings apply them (step 7).
 */
export const overridesProblem: ShellKeyCheckV1 = (value) => {
	if (!Array.isArray(value)) return { problem: 'must be a list' };
	if (value.length > SHELL_LIST_MAX)
		return { problem: `must hold at most ${SHELL_LIST_MAX} items` };
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== 'object' || item === null || Array.isArray(item))
			return { problem: 'must hold only { command, target?, keys } objects' };
		const { command, target, keys, ...rest } = item as Record<string, unknown>;
		const extra = Object.keys(rest)[0];
		if (extra !== undefined) return { problem: `must not name '${extra}' in an override` };
		if (typeof command !== 'string' || command.length > 128 || !COMMAND.test(command))
			return { problem: 'must name each command by its name, such as palette-open' };
		if (
			target !== undefined &&
			(typeof target !== 'string' || target.length < 1 || target.length > 128)
		)
			return { problem: 'must give a target of 1 to 128 characters, or none' };
		// R8 (step 7's reviews): a target names `section-open`'s section or a layout toggle's part, and nothing else's.
		if (
			target !== undefined &&
			command !== 'section-open' &&
			!(command === 'layout-set' && LAYOUT_TARGETS.includes(target as string))
		)
			return {
				problem: `must not give '${command}' the target '${target}'`,
				suggestion: TARGET_SUGGESTION,
			};
		if (keys !== null) {
			const chords = typeof keys === 'string' ? keys.split(' ') : [];
			if (chords.length < 1 || chords.length > 2 || !chords.every(isChord))
				return {
					problem: 'must give keys as one chord or two, such as Mod+Shift+H, or null to unbind',
				};
			const reserved = chords.find((chord) => OVERRIDE_RESERVED.includes(chord));
			if (reserved) return { code: 'KEYBINDING_RESERVED', problem: `must not bind ${reserved}` };
			// A sequence's first chord has Mod and is never a reserved chord (8.1), so it never delays one.
			const [first, second] = chords as [string, string | undefined];
			// R7 (step 7's reviews): a chord alone carries Mod, Ctrl or Meta, as an app's does, or is a function key.
			if (
				second === undefined &&
				!/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(first.split('+').pop() as string)
			) {
				const modifiers = first.split('+').slice(0, -1);
				if (!modifiers.some((modifier) => ['Mod', 'Ctrl', 'Meta'].includes(modifier)))
					return {
						problem: `must not bind ${first} alone, which typing would press`,
						suggestion: 'Bind a chord with Mod, such as Mod+Shift+K, or a function key, such as F7',
					};
			}
			if (second !== undefined && !first.split('+').includes('Mod'))
				return { problem: 'must begin a sequence with a Mod chord, such as Mod+G P' };
			if (second !== undefined && RESERVED_CHORDS.includes(first))
				return { code: 'KEYBINDING_RESERVED', problem: `must not begin a sequence with ${first}` };
		}
		// 8.3: F6 and Shift+F6 themselves are neither rebound nor unbound, now that R1 names their actions.
		if (command === 'shell-focus-next' || command === 'shell-focus-previous')
			return {
				code: 'KEYBINDING_RESERVED',
				problem: `must not rebind or unbind ${command === 'shell-focus-next' ? 'F6' : 'Shift+F6'}`,
			};
		const binding = JSON.stringify([command, target ?? null]);
		if (seen.has(binding)) return { problem: 'must override each binding once' };
		seen.add(binding);
	}
	return undefined;
};

/**
 * The stored overrides the kernel applies (the re-check's 8): the whole list when it passes its check; else each entry
 * that passes alone, the first of each command and target, at most 64, and how many were dropped.
 */
export function usableOverrides(value: unknown): { kept: KeybindingOverrideV1[]; dropped: number } {
	if (!Array.isArray(value)) return { kept: [], dropped: 0 };
	if (overridesProblem(value) === undefined)
		return { kept: value as KeybindingOverrideV1[], dropped: 0 };
	const kept: KeybindingOverrideV1[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (kept.length >= SHELL_LIST_MAX || overridesProblem([item]) !== undefined) continue;
		const { command, target } = item as KeybindingOverrideV1;
		const binding = JSON.stringify([command, target ?? null]);
		if (seen.has(binding)) continue;
		seen.add(binding);
		kept.push(item as KeybindingOverrideV1);
	}
	return { kept, dropped: value.length - kept.length };
}

/** `loam.notifications.muted` (3.7): instance ids, never the shell or an agent (`SETTING_MUTE_SHELL`). */
const muted: ShellKeyCheckV1 = (value) => {
	if (
		Array.isArray(value) &&
		value.some(
			(item) => item === 'shell' || (typeof item === 'string' && item.startsWith('agent:'))
		)
	)
		return { code: 'SETTING_MUTE_SHELL', problem: 'must not mute the shell or an agent' };
	const problem = instanceList(value);
	return problem ? { problem } : undefined;
};

/** `loam.rail.order`'s check: instance ids, first to last. */
const order: ShellKeyCheckV1 = (value) => {
	const problem = instanceList(value);
	return problem ? { problem } : undefined;
};

/** `loam.rail`, a person's own rail order (3.7; R8, D75): instance ids, first to last; the rest follow in theirs. */
export const RAIL_SECTION: SettingSectionV1 = Object.freeze({
	id: 'rail',
	title: 'Rail',
	description: 'The order of the apps in the rail, yours on every project.',
	levels: ['person'],
	schema: {
		type: 'object',
		properties: {
			order: {
				type: 'array',
				title: 'App order',
				description:
					'The apps listed here come first, in this order; the rest follow in the workspace’s order.',
				items: { type: 'string' },
				maxItems: SHELL_LIST_MAX,
				uniqueItems: true,
				default: [],
			},
		},
		additionalProperties: false,
	},
}) as unknown as SettingSectionV1;

/** `loam.keybindings` (3.7; 8.3): a person's overrides, human (3.2). */
export const KEYBINDINGS_SECTION: SettingSectionV1 = Object.freeze({
	id: 'keybindings',
	title: 'Keybindings',
	description:
		'Your own keys for commands: rebind or unbind any binding but F6, Shift+F6 and Escape.',
	levels: ['person'],
	schema: {
		type: 'object',
		properties: {
			overrides: {
				type: 'array',
				title: 'Overrides',
				description: 'Each names a command and its keys, or no keys to unbind it.',
				items: {
					type: 'object',
					properties: {
						command: { type: 'string' },
						target: { type: 'string' },
						keys: { type: ['string', 'null'] },
					},
					required: ['command', 'keys'],
					additionalProperties: false,
				},
				maxItems: SHELL_LIST_MAX,
				default: [],
			},
		},
		additionalProperties: false,
	},
}) as unknown as SettingSectionV1;

/**
 * `loam.notifications` (3.7): which toasts also land in the inbox (6.1; a sticky one always does), and the apps whose
 * notices stay quiet. A toast still dismisses itself on its timer whatever `toastSticky` says (step 5's correction).
 */
export const NOTIFICATIONS_SECTION: SettingSectionV1 = Object.freeze({
	id: 'notifications',
	title: 'Notifications',
	description: 'Which toasts are kept in your inbox, and the apps whose notices stay quiet.',
	levels: ['person'],
	schema: {
		type: 'object',
		properties: {
			toastSticky: {
				type: 'string',
				title: 'Keep toasts in the inbox',
				description:
					'Which toasts are also kept in your inbox after they close. Toasts an app marks to stay are always kept.',
				enum: ['never', 'danger', 'always'],
				enumTitles: ['Never', 'Only errors', 'Always'],
				default: 'danger',
			},
			muted: {
				type: 'array',
				title: 'Muted apps',
				description:
					'Their notices are kept and counted, but never announced or shown as a toast. Confirmations are never muted.',
				items: { type: 'string' },
				maxItems: SHELL_LIST_MAX,
				uniqueItems: true,
				default: [],
			},
		},
		additionalProperties: false,
	},
}) as unknown as SettingSectionV1;

/** `copilot.turn` section id and defaults (phase 5 specification, 4.4 and 9.5). */
export const COPILOT_TURN_SECTION_ID = 'copilot.turn';

export const COPILOT_TURN_KEY_ORDER = Object.freeze([
	'calls',
	'iterations',
	'seconds',
	'inputTokens',
	'outputTokens',
	'units',
	'delegations',
] as const);

export const COPILOT_TURN_SECTION_DEFAULTS = Object.freeze({
	calls: 200,
	iterations: 50,
	seconds: 1_800,
	inputTokens: 4_000_000,
	outputTokens: 16_384,
	units: 100,
	delegations: 8,
});

/**
 * `copilot.turn`, a workspace section an owner writes (phase 5 specification, 4.4 and 9.5): bounds every copilot
 * turn's calls, model rounds, wall-clock seconds, token budgets, fresh-context units, and specialist delegations.
 */
export const COPILOT_TURN_SECTION: SettingSectionV1 = Object.freeze({
	id: 'turn',
	title: 'Copilot turns',
	description:
		'Per-turn limits for the copilot: command calls, model rounds, wall-clock seconds, token ceilings, units, and specialist delegations.',
	levels: ['workspace'],
	schema: {
		type: 'object',
		properties: {
			calls: {
				type: 'integer',
				title: 'Command calls per turn',
				description: 'From 1 to 1,000.',
				minimum: 1,
				maximum: 1_000,
				default: COPILOT_TURN_SECTION_DEFAULTS.calls,
			},
			iterations: {
				type: 'integer',
				title: 'Model rounds per turn',
				description: 'From 1 to 200.',
				minimum: 1,
				maximum: 200,
				default: COPILOT_TURN_SECTION_DEFAULTS.iterations,
			},
			seconds: {
				type: 'integer',
				title: 'Wall-clock seconds per turn',
				description: 'From 10 to 7,200.',
				minimum: 10,
				maximum: 7_200,
				default: COPILOT_TURN_SECTION_DEFAULTS.seconds,
			},
			inputTokens: {
				type: 'integer',
				title: 'Input token ceiling per turn',
				description: 'From 10,000 to 10,000,000.',
				minimum: 10_000,
				maximum: 10_000_000,
				default: COPILOT_TURN_SECTION_DEFAULTS.inputTokens,
			},
			outputTokens: {
				type: 'integer',
				title: 'Output token ceiling per model round',
				description: 'From 256 to 131,072.',
				minimum: 256,
				maximum: 131_072,
				default: COPILOT_TURN_SECTION_DEFAULTS.outputTokens,
			},
			units: {
				type: 'integer',
				title: 'Fresh-context units per turn',
				description: 'From 0 to 500.',
				minimum: 0,
				maximum: 500,
				default: COPILOT_TURN_SECTION_DEFAULTS.units,
			},
			delegations: {
				type: 'integer',
				title: 'Specialist delegations per turn',
				description: 'From 1 to 32.',
				minimum: 1,
				maximum: 32,
				default: COPILOT_TURN_SECTION_DEFAULTS.delegations,
			},
		},
		additionalProperties: false,
	},
}) as SettingSectionV1;

/** `copilot.sessions` section id and default retention days (phase 5 specification, 9.8). */
export const COPILOT_SESSIONS_SECTION_ID = 'copilot.sessions';
export const COPILOT_SESSIONS_DAYS_DEFAULT = 30;

/**
 * `copilot.sessions`, a workspace section an owner writes (phase 5 specification, 9.8): how many days
 * ended copilot sessions and terminal durable runs are retained before pruning.
 */
export const COPILOT_SESSIONS_SECTION: SettingSectionV1 = Object.freeze({
	id: 'sessions',
	title: 'Copilot sessions',
	description: 'How long ended copilot sessions and durable run records are kept.',
	levels: ['workspace'],
	schema: {
		type: 'object',
		properties: {
			days: {
				type: 'integer',
				title: 'Retention window (days)',
				description: 'From 1 to 3,650.',
				minimum: 1,
				maximum: 3_650,
				default: COPILOT_SESSIONS_DAYS_DEFAULT,
			},
		},
		additionalProperties: false,
	},
}) as SettingSectionV1;

/**
 * The shell's sections, in the settings tree's order (3.5): Appearance, the rail beside it, Keybindings, Notifications,
 * Limits, Documents, Copilot turns, and Copilot sessions. Autonomy is the chrome's own entry (step 8), and Experiments join with step 9.
 */
export const SHELL_SECTIONS: readonly KnownSectionV1[] = Object.freeze<KnownSectionV1[]>([
	{ fullId: 'loam.appearance', section: APPEARANCE_SECTION, owner: 'shell' },
	{ fullId: 'loam.rail', section: RAIL_SECTION, owner: 'shell', checks: { order } },
	{
		fullId: 'loam.keybindings',
		section: KEYBINDINGS_SECTION,
		owner: 'shell',
		checks: { overrides: overridesProblem },
		// R5 (step 7): a person's overrides are theirs in this workspace alone.
		workspaceKeyed: true,
	},
	{
		fullId: 'loam.notifications',
		section: NOTIFICATIONS_SECTION,
		owner: 'shell',
		checks: { muted },
	},
	{ fullId: 'loam.limits', section: LIMITS_SECTION, owner: 'shell', relate: quarter },
	{ fullId: 'loam.documents', section: DOCUMENTS_SECTION, owner: 'shell' },
	{ fullId: COPILOT_TURN_SECTION_ID, section: COPILOT_TURN_SECTION, owner: 'shell' },
	{ fullId: COPILOT_SESSIONS_SECTION_ID, section: COPILOT_SESSIONS_SECTION, owner: 'shell' },
]);

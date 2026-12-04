/**
 * @fileoverview What a deployer may say of a native or view app's commands (Loam phase 5 specification, 9.1): that
 * other apps may not call one, `commands."<name>".expose.apps = false`. Its manifest is its declaration, so an entry
 * only takes away; every other override is a mounted instance's, whose entry is the declaration (D65). Pure, with no
 * validator, so the reader, `loam deployment check` and the kernel share one rule.
 */

/** Whether `commands` only closes commands to other apps, so it is no sign of a mounted instance. */
export function onlyClosesToApps(commands: unknown): boolean {
	if (typeof commands !== 'object' || commands === null) return false;
	const overrides = Object.values(commands);
	// An empty table closes nothing, so it stays what it was: a mounted instance's.
	if (overrides.length === 0) return false;
	return overrides.every(
		(override) =>
			hasOnly(override, 'expose') &&
			hasOnly(override.expose, 'apps') &&
			override.expose.apps === false
	);
}

function hasOnly<Key extends string>(value: unknown, key: Key): value is Record<Key, unknown> {
	if (typeof value !== 'object' || value === null) return false;
	const keys = Object.keys(value);
	return keys.length === 1 && keys[0] === key;
}

/** The first of `keys` that only a mounted instance's entry has, or none. */
export function mountedKeyOf<Key extends string>(
	entry: Readonly<Partial<Record<Key, unknown>>>,
	keys: readonly Key[]
): Key | undefined {
	return keys.find(
		(key) => entry[key] !== undefined && !(key === 'commands' && onlyClosesToApps(entry[key]))
	);
}

/** Why a native or view app's entry does not fit its package's commands: a key it cannot have, or a name it lacks. */
export function nativeEntryProblem<Key extends string>(
	entry: Readonly<Partial<Record<Key | 'commands', unknown>>>,
	keys: readonly Key[],
	plugin: {
		plugin: { kind: string };
		commands?: ReadonlyArray<{ name: string }>;
	}
): { key: string; message: string; suggestion: string } | undefined {
	const { kind } = plugin.plugin;
	const stray = mountedKeyOf(entry, keys);
	if (stray === 'commands') {
		return {
			key: stray,
			message: `\`commands\` of a \`${kind}\` app can only close a command to other apps: its manifest says the rest.`,
			suggestion:
				'Keep only `commands."<name>".expose.apps = false`, or point `package` at a mounted app.',
		};
	}
	if (stray !== undefined) {
		return {
			key: stray,
			message: `\`${stray}\` is for a mounted instance, and this package is \`${kind}\`.`,
			suggestion: 'Remove the key, or point `package` at a mounted app.',
		};
	}
	// A misspelled name would leave the command it meant open, so it is refused, never a warning.
	const unknown = Object.keys((entry.commands as object | undefined) ?? {}).find(
		(name) => !plugin.commands?.some((command) => command.name === name)
	);
	return unknown === undefined
		? undefined
		: {
				key: 'commands',
				message: `\`commands."${unknown}"\` names no command of this package.`,
				suggestion: "Use the command's name in the app's manifest, or remove the entry.",
			};
}

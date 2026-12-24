/**
 * The arguments each command takes without a flag, in order. The parser binds them and `--help`
 * lists them, from the same tables.
 */

/** Commands that take exactly one argument, or the option it stands for. */
export const SINGLE_REQUIRED_POSITIONAL: Record<string, string> = {
	render: 'id',
	inspect: 'id',
	matrix: 'id',
	'page-check': 'file',
	build: 'outDir',
	'pack-export': 'directory',
	'point-check': 'id',
	'note-reopen': 'id',
	'job-create': 'id',
	'job-run': 'id',
	'decision-get': 'decision',
};

/** Commands that take one argument or none. */
export const OPTIONAL_SINGLE_POSITIONAL: Record<string, string> = {
	run: 'id',
	a11y: 'id',
	profile: 'id',
	baseline: 'id',
	themes: 'id',
	coverage: 'component',
	contract: 'component',
	pack: 'component',
	'pack-check': 'component',
	'note-check': 'specimen',
	'panel-walk': 'job',
	'pattern-compare': 'pattern',
	'pattern-merge': 'pattern',
};

/** Commands whose arguments are one list. */
export const VARIADIC_LIST_POSITIONAL: Record<string, string> = {
	brief: 'tags',
	capture: 'ids',
	compare: 'ids',
	'design-states': 'commands',
};

/** One argument of a command. */
export interface Positional {
	/** The input fields it can fill: more than one when its form says which. */
	fields: string[];
	/** Its fields' option names, unless given. */
	name?: string;
	/** For one with several fields, none of which the command always requires. */
	required?: true;
	/** Takes every argument that is left. */
	many?: true;
	/** In place of what its fields' options say. */
	description?: string;
}

/** The commands `cli.ts` binds by a rule of their own. */
const SHAPED_POSITIONALS: Record<string, Positional[]> = {
	diff: (['left', 'right'] as const).map((side) => ({
		fields: [side],
		name: `${side}-file`,
		description: `A capture saved with --output. Instead, --${side}-set with --${side}-id names one in a capture set, and --${side} takes its JSON.`,
	})),
	review: [{ fields: ['before'] }, { fields: ['after'] }],
	point: [
		{
			fields: ['pointer', 'id'],
			required: true,
			description:
				'A specimen: URI copied from the review page. Or an entry id, with --role or --selector to say which element.',
		},
	],
	'point-move': [{ fields: ['id'] }, { fields: ['to'] }],
	'note-add': [{ fields: ['point', 'pointer'], required: true }],
	'note-move': [{ fields: ['id'] }, { fields: ['point', 'pointer'], required: true }],
	'note-resolve': [
		{
			fields: ['id', 'ids'],
			name: 'ids',
			required: true,
			many: true,
			description: 'The notes to resolve, as note-<12 characters>.',
		},
	],
	suggest: [{ fields: ['component'] }],
	'pattern-fork': [{ fields: ['source'] }, { fields: ['target'] }],
	'decision-discard': [{ fields: ['decision'] }, { fields: ['variants'], many: true }],
	'decision-restore': [{ fields: ['decision'] }, { fields: ['variants'], many: true }],
	'design-observe': [{ fields: ['decision'] }, { fields: ['journal'] }],
	'panel-review': [{ fields: ['change', 'run'], required: true }],
	'panel-calibrate': [{ fields: ['action'] }, { fields: ['sample'] }],
};

/** A command's arguments in order; empty when it takes none. */
export function positionalsOf(action: string): Positional[] {
	const list = VARIADIC_LIST_POSITIONAL[action];
	if (list) return [{ fields: [list], many: true }];
	const single = SINGLE_REQUIRED_POSITIONAL[action] ?? OPTIONAL_SINGLE_POSITIONAL[action];
	return single ? [{ fields: [single] }] : (SHAPED_POSITIONALS[action] ?? []);
}

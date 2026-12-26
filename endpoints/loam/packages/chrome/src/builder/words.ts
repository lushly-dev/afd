/**
 * @fileoverview What the builder section (phase 7 specification, 7) says of an artifact, and what the stage's console
 * reads of a checked draft: pure functions over the records `app-artifact-get` and `app-check` return, in the `builder`
 * chunk alone. An artifact's titles, descriptions and findings are its author's text (3.7): the section renders them as
 * text, never markup.
 */

import type {
	AppArtifactMetadataV1,
	AppCheckFindingV1,
	AppCheckReportV1,
} from '@lushly-dev/loam-kernel';

type Draft = AppArtifactMetadataV1['draft'];
type Publication = AppArtifactMetadataV1['publication'];

/** A draft's state in words (5.2). */
export const draftWords = (draft: Draft): string => (draft === 'checked' ? 'Checked' : 'Editing');

/** Its widest live version in words (5.2). */
export const publicationWords = (publication: Publication): string =>
	publication === 'self'
		? 'Published to you'
		: publication === 'team'
			? 'Published to the team'
			: publication === 'revoked'
				? 'Revoked'
				: 'Not published';

/** An artifact's line in the list and under the stage's heading: its draft and its publication. */
export const artifactMeta = (artifact: { draft: Draft; publication: Publication }): string =>
	`${draftWords(artifact.draft)} · ${publicationWords(artifact.publication)}`;

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The check result's summary (7.2): of the draft's current revision, or that none is. */
export function checkSummary(artifact: Pick<AppArtifactMetadataV1, 'check' | 'revision'>): string {
	const report = artifact.check;
	if (!report) return `Revision ${artifact.revision} is not checked`;
	const warnings = report.warnings.length;
	if (report.ok)
		return warnings === 0
			? `Revision ${artifact.revision} passed its check`
			: `Revision ${artifact.revision} passed its check, with ${count(warnings, 'warning')}`;
	return `Revision ${artifact.revision} failed its check: ${count(report.refusals.length, 'refusal')}${
		warnings === 0 ? '' : `, ${count(warnings, 'warning')}`
	}`;
}

/** Whether a finding is the warning that the app now runs in other places (D266). */
export const ofLevels = (each: { code: string }): boolean => each.code === 'APP_LEVELS_CHANGED';

/** What a refused publish says on the stage, which sends the field a caller is told to send (D266). */
export const onStage = (text: string): string => text.replace(/ with levels.+/, '');

/**
 * "Ask the builder to fix" (7.2): the message the person sends the builder session about the last check. It names the
 * findings by count and code, the shell's words alone: their messages and places quote the draft (3.7), which the agent
 * reads through the report, a tainted read, never as the person's own text. Empty when there is nothing to fix: a change of
 * levels is what the person asked for (D266).
 */
export function fixMessage(report: AppCheckReportV1): string {
	const warnings = report.warnings.filter((each) => !ofLevels(each));
	const codes = [...new Set([...report.refusals, ...warnings].map((each) => each.code))];
	if (!codes[0]) return '';
	return `Fix what the last check of this app found: ${count(report.refusals.length, 'refusal')} and ${count(
		warnings.length,
		'warning'
	)} (${codes.join(', ')}). Read the check report, change the draft, then check it again.`;
}

/**
 * The `layout-set` that opens the copilot for "Ask the builder to fix" (7.2): the agents' pane, or in the compact class its
 * drawer, which `agents.open` does not open (step 9's review).
 */
export const copilotOpening = (
	layoutClass: string | undefined
): { compact: { drawer: 'agents' } } | { agents: { open: true } } =>
	layoutClass === 'compact' ? { compact: { drawer: 'agents' } } : { agents: { open: true } };

/** Where a finding points: its file and line, its manifest key, or nothing. */
export const findingWhere = (finding: AppCheckFindingV1): string =>
	finding.path !== undefined
		? finding.line !== undefined
			? `${finding.path}:${finding.line}`
			: finding.path
		: (finding.key ?? '');

/** The checked manifest's parts the stage reads (`ManifestV5`'s, as the check report keeps them). */
export interface CheckedManifest {
	plugin?: { id?: string; title?: string; version?: string };
	grants?: Array<{ name?: string; reason?: string; required?: boolean }>;
	commands?: Array<{
		name?: string;
		title?: string;
		description?: string;
		effects?: string[];
		destructive?: boolean;
		input_schema?: unknown;
		expose?: { palette?: boolean };
	}>;
	ui?: { resources?: Array<{ uri?: string }> };
	view?: { runtime?: string };
}

/** The manifest a passing check kept, or null: the stage runs only a checked revision (section 6). */
export const checkedManifest = (report: AppCheckReportV1 | null): CheckedManifest | null =>
	report?.ok === true && report.manifest !== null && typeof report.manifest === 'object'
		? (report.manifest as CheckedManifest)
		: null;

/** The view's resource a worker view opens, when the checked draft has one (7.2: the stage's View tab). */
export function viewResource(manifest: CheckedManifest | null): string | null {
	if (manifest?.view?.runtime !== 'worker') return null;
	const uri = manifest.ui?.resources?.[0]?.uri;
	return typeof uri === 'string' && uri !== '' ? uri : null;
}

/**
 * The preview's commands as `app-command-list` answers them, which the console reads (phase 1's 7.7): a draft's
 * commands run only on its preview copy, which no catalog read lists, so the stage answers the console's read from the
 * check. The console runs a command on the palette's registry, which holds none with `expose.palette = false`: those
 * are counted as hidden, as an installed app's are. Mutation is derived from `effects`, as everywhere: anything but
 * `inspect` changes something.
 */
export function consoleRows(manifest: CheckedManifest): {
	commands: Array<Record<string, unknown>>;
	hidden: number;
} {
	const named = (manifest.commands ?? []).filter(
		(command) => typeof command.name === 'string' && command.name !== ''
	);
	const commands = named.flatMap((command) =>
		command.expose?.palette !== false
			? [
					{
						name: command.name,
						...(command.title ? { title: command.title } : {}),
						...(command.description ? { description: command.description } : {}),
						mutation: (command.effects ?? []).some((effect) => effect !== 'inspect'),
						destructive: command.destructive === true,
						inputSchema: command.input_schema ?? { type: 'object' },
					},
				]
			: []
	);
	return { commands, hidden: named.length - commands.length };
}

/** What no preview is served (D214): its calls through these grants are refused (`APP_PREVIEW_GRANT_REFUSED`). */
const REFUSED_GRANTS = new Set(['documents', 'projects', 'events']);

/**
 * The console's `app-get` for a preview: the draft's title, version and grants, required unless the manifest says not
 * (as the kernel reads them), and served but for what a preview is refused (3.7, D214).
 */
export const consoleDetail = (manifest: CheckedManifest, title: string) => ({
	title,
	kind: 'view',
	version: manifest.plugin?.version ?? '',
	trust: 'artifact',
	trustLine: 'An app built in this workspace, running as a preview',
	state: 'ready',
	grants: (manifest.grants ?? []).map((grant) => ({
		name: grant.name,
		reason: grant.reason ?? '',
		required: grant.required !== false,
		served: !REFUSED_GRANTS.has(grant.name ?? ''),
	})),
});

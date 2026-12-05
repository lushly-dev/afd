/**
 * @fileoverview A mounted entry's `approvals` and its commands' `preview` (Loam phase 5 specification, 7.2; D146): the
 * deployer opts an instance in, and names, for each command the shell may release, a read of the same instance that
 * shows the person what it will do. What the reader checks here, before anything runs; the rest (which commands the
 * server holds, and whether a preview is a read) is known only from discovery, where the kernel refuses the release.
 *
 * `deployment check` cannot see which commands a server holds for approval, so its rule is the one a file can show: an
 * `approvals = "shell"` entry that names no command with a preview releases nothing, and a preview on an entry that
 * releases nothing, or naming the command it previews, is a mistake. A preview's `optional` (N6) names keys of its own
 * `input`, each once.
 */

import type { DeploymentRefusal } from './types.js';

/** What the reader reads of an entry here. */
interface ApprovalsEntry {
	approvals?: 'none' | 'shell';
	commands?: Readonly<Record<string, { preview?: PreviewEntry } | undefined>>;
}

/** A command's `preview`, as the file names it. */
interface PreviewEntry {
	command: string;
	input: readonly string[];
	optional?: readonly string[];
}

/** The two codes these rules refuse with, which a plugin's manifest shares (phase 5 no-terminal amendment, 4.4). */
export type ApprovalsRefusalCode = Extract<
	DeploymentRefusal['code'],
	'DEPLOYMENT_PREVIEW_REQUIRED' | 'DEPLOYMENT_PREVIEW_INVALID'
>;

type Refuse = (
	code: ApprovalsRefusalCode,
	pointer: string,
	message: string,
	suggestion: string
) => void;

/** The keys of a preview, as the file names them, for a pointer. */
const commandPointer = (name: string, key = ''): string =>
	`/commands/${name.replaceAll('~', '~0').replaceAll('/', '~1')}${key}`;

export const PREVIEW_SHAPE =
	'`commands."<name>".preview = { command = "<a read of this instance>", input = ["<key>", …] }`';

/** 7.2's rules a file can show: refused with the key and a suggestion, as every reader's refusal is. */
export function approvalsRefusals(entry: ApprovalsEntry, refuse: Refuse): void {
	const shell = entry.approvals === 'shell';
	const previewed = Object.entries(entry.commands ?? {}).filter(
		(pair): pair is [string, { preview: PreviewEntry }] => pair[1]?.preview !== undefined
	);
	if (shell && previewed.length === 0) {
		refuse(
			'DEPLOYMENT_PREVIEW_REQUIRED',
			'/approvals',
			'`approvals = "shell"` releases only a command that names a preview, and this instance names none, so a command the server holds for approval could never run from Loam.',
			`Give each command the server holds for a person's approval a preview, ${PREVIEW_SHAPE}, or set \`approvals = "none"\`.`
		);
	}
	for (const [name, { preview }] of previewed) {
		if (!shell) {
			refuse(
				'DEPLOYMENT_PREVIEW_INVALID',
				commandPointer(name, '/preview'),
				'A preview is shown only when the shell releases the command, and this instance does not say `approvals = "shell"`.',
				'Set `approvals = "shell"` on this instance, or remove `preview`.'
			);
		} else if (preview.command === name) {
			refuse(
				'DEPLOYMENT_PREVIEW_INVALID',
				commandPointer(name, '/preview/command'),
				'A preview names a read that shows what the command will do, not the command itself.',
				`Name a read of the same instance, such as the one that shows the draft a send sends: ${PREVIEW_SHAPE}.`
			);
		}
		optionalRefusals(name, preview, refuse);
	}
}

/**
 * N6: `optional` lists keys of the preview's own `input`, each once, so a key the call may leave out is still one the
 * preview reads by; and it leaves at least one key of `input` required, so every preview is tied to something the call
 * names. Each key out of place is refused at its index, naming it, and a list of every key at the list. The projection's
 * check (`check-projection.ts`) runs it too, so a projection no reader wrote cannot carry what a reader refuses.
 */
export function optionalRefusals(name: string, preview: PreviewEntry, refuse: Refuse): void {
	const optional = preview.optional ?? [];
	const seen = new Set<string>();
	optional.forEach((key, index) => {
		const pointer = commandPointer(name, `/preview/optional/${index}`);
		if (seen.has(key)) {
			refuse(
				'DEPLOYMENT_PREVIEW_INVALID',
				pointer,
				`\`preview.optional\` lists \`${key}\` more than once.`,
				`List \`${key}\` once under \`preview.optional\`.`
			);
		} else if (!preview.input.includes(key)) {
			refuse(
				'DEPLOYMENT_PREVIEW_INVALID',
				pointer,
				`\`preview.optional\` lists \`${key}\`, which \`preview.input\` does not, so the preview never reads by it.`,
				`List under \`preview.optional\` only keys of \`preview.input\`, or add \`${key}\` to \`preview.input\`.`
			);
		}
		seen.add(key);
	});
	if (optional.length > 0 && preview.input.every((key) => seen.has(key))) {
		refuse(
			'DEPLOYMENT_PREVIEW_INVALID',
			commandPointer(name, '/preview/optional'),
			'`preview.optional` lists every key of `preview.input`, so a call that gives none of them would read a preview tied to nothing it names.',
			'Leave out of `preview.optional` at least one key of `preview.input`, such as the one that names what the command acts on.'
		);
	}
}

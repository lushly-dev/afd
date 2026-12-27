/**
 * @fileoverview "Copy for an agent" (D262): one line that says what a thing in Loam is and holds the call that finds it,
 * for a person to paste to Loam's own agent or to one connected to it. It opens nothing: whoever makes the call is
 * allowed or refused it as ever. `loam-shell` asks the clipboard in the press, and loads this for the line.
 */

import type { AppSummary, LoamKernel } from '@lushly-dev/loam-kernel';
import type { MainStateV1 } from './url-sync.js';

/** What a person copies: a document, a project, by its slug, or one of its parts; with none of them, what main shows. */
export interface CopyTargetV1 {
	document?: string;
	project?: string;
	part?: string;
}

/** What it reads of the shell. */
export interface CopyHostV1 {
	readonly appList: readonly AppSummary[];
	/** Main's "Nothing here", or what it shows. */
	readonly route: 'home' | 'not-found';
	readonly shadowRoot: ShadowRoot | null;
}

/** Why there is no line, in the words the toast gives. */
class NoLine extends Error {}
const nothing = () => new NoLine('open a project, a document or an app first');

/** Somebody's words on one line and inside their own quotes, with nothing in them that cannot be seen. */
const quoted = (words: string): string => {
	const line = words
		.replace(/[“”]/g, '"')
		.replace(/[\s\p{Cc}]+/gu, ' ')
		// The two joiners are part of how some scripts and emoji are written.
		.replace(/(?![\u200c\u200d])\p{Cf}/gu, '')
		.trim();
	return `“${[...line].slice(0, 80).join('')}”`;
};

const lineOf = (title: string, what: string, command: string, input: object): string =>
	`${quoted(title)}, ${what}: ${command} ${JSON.stringify(input)}`;

/** The line, read with `call`, the presser's own, which is refused once somebody else is signed in. */
export async function lineFor(
	host: CopyHostV1,
	call: LoamKernel['call'],
	{ document, project, part }: CopyTargetV1 = {}
): Promise<string> {
	const read = async <T extends object>(name: string, input?: object): Promise<T> => {
		const { data } = await call<T>(name, input);
		if (!data) throw new NoLine('it cannot be read');
		return data;
	};
	if (document) {
		const { title } = await read<{ title: string }>('document-get', { document });
		return lineOf(title, 'a document in Loam', 'document-get', { document });
	}
	if (project) {
		const { name, parts } = await read<{
			name: string;
			parts?: Array<{ id: string; title: string }>;
		}>('project-get', { project });
		const piece = parts?.find(({ id }) => id === part);
		if (part && !piece) throw nothing();
		return lineOf(
			piece?.title ?? name,
			piece ? `the part ${part} of the project ${quoted(name)} in Loam` : 'a project in Loam',
			'project-get',
			{ project }
		);
	}
	const [{ project: at }, { active, section, path }] = await Promise.all([
		read<Pick<MainStateV1, 'project'>>('scope-get'),
		read<Pick<MainStateV1, 'active' | 'section' | 'path'>>('section-get'),
	]);
	// "Nothing here", or a mounted server's view, covers what the kernel has open.
	if (host.route === 'not-found' || host.shadowRoot?.querySelector('loam-main[data-mounted-ui]'))
		throw nothing();
	if (active !== null)
		return lineOf(
			host.appList.find((app) => app.instance === active)?.title ?? active,
			`an app in ${at ? `the project ${quoted(at.name ?? at.slug)} (${at.slug}) in ` : ''}Loam${path && `, open at ${encodeURI(path)}`}`,
			'app-get',
			{ instance: active }
		);
	if (section === 'documents' && path) return lineFor(host, call, { document: path });
	if (at && !path && (section === null || section === 'projects' || section === 'documents'))
		return lineFor(host, call, { project: at.slug });
	throw nothing();
}

/** The toast that says it was copied, without the name, since it may outlast who may read it; or why nothing was. */
export function told(
	written: PromiseSettledResult<unknown>,
	line: PromiseSettledResult<unknown>
): { message: string; tone: string } {
	if (written.status === 'fulfilled')
		return {
			message: 'Copied. Paste it to an agent to show it what you mean',
			tone: 'success',
		};
	const why =
		line.status === 'rejected'
			? line.reason instanceof NoLine
				? line.reason.message
				: 'it cannot be read'
			: navigator.clipboard
				? 'allow this page to use the clipboard, then try again'
				: 'a page can copy only when it is served over HTTPS';
	return { message: `Nothing was copied: ${why}`, tone: 'warning' };
}

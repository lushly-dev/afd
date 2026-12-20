/**
 * @fileoverview The builder stage's Export tab (phase 7 specification, 11.1 and 11.3, #4592), a chunk of its own loaded
 * when the tab first opens, measured by its own row beside the section's `builder` chunk (14.2, 14.10). It chooses the draft or a
 * version (`app-version-list`), the newest version first chosen when there is one, runs `app-export` and writes its
 * package as a `.zip` in the page, saved as a download; and it lists promotion's steps, which happen outside the shell,
 * as the stage's "Promotion steps" opens them. On the hosted lane it offers the version chosen to the team
 * (`app-publish-team`, 10.5). A version's changelog is its author's text (3.7): an option's text, never markup.
 */

import type { AppArtifactMetadataV1, AppVersionV1, LoamKernel } from '@lushly-dev/loam-kernel';
import { zipFiles, zipFolder } from './zip.js';

interface Answer<T = unknown> {
	success: boolean;
	data?: T;
	error?: { code?: string; message?: string; suggestion?: string };
}

/** What the tab needs of the stage it is in. */
export interface ExportHost {
	kernel: LoamKernel;
	/** Whether this panel is still the stage's, for the same person: an answer for another is dropped. */
	active(): boolean;
	/** The record the stage shows now. */
	record(): AppArtifactMetadataV1 | null;
	say(text: string): void;
	failed(answer: Answer): string;
	button(label: string, run: () => unknown, primary?: boolean): HTMLButtonElement;
	/** Draw the stage again, after a read or an export. */
	rerender(): void;
}

/** Save an archive the page wrote as a download (11.1), as the profile's export saves its JSON. */
function download(filename: string, bytes: Uint8Array): void {
	const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/zip' }));
	const link = document.createElement('a');
	link.href = url;
	link.download = filename;
	try {
		link.click();
	} finally {
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	}
}

/** An element whose text is always text. */
function el(
	tag: string,
	attributes: Record<string, string> = {},
	...children: Array<Node | string>
): HTMLElement {
	const element = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
	element.append(...children);
	return element;
}

// Compact per-rule CSS literals, as the builder's, so Rolldown constant-folds them without template whitespace (#4668).
const STYLES =
	'.promote{display:grid;gap:var(--violet-space-stack-tight)}' +
	'ol{display:grid;gap:var(--violet-space-stack-tight);margin:0;padding-inline-start:var(--violet-space-inline-group)}' +
	'select{min-block-size:var(--violet-size-target-natural);max-inline-size:100%;padding-inline:var(--violet-space-inline-group);border:1px solid var(--violet-color-field-border);border-radius:var(--violet-radius-control);background:var(--violet-color-field-background);color:var(--violet-color-field-text);font:inherit}' +
	'select:focus-visible,h3:focus-visible{outline:var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);outline-offset:var(--violet-space-inline-hairline)}';

const adopted = new WeakSet<ShadowRoot>();

/** The tab's rules, after the section's own, once per shadow root. */
export function adoptExportStyles(root: ShadowRoot): void {
	if (adopted.has(root)) return;
	adopted.add(root);
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(STYLES);
	root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
}

/** The archive's file name: the folder, then the draft's revision or the version. */
export const exportFilename = (
	instance: string,
	from: 'draft' | number,
	revision: number
): string => `${zipFolder(instance)}-${from === 'draft' ? `draft-r${revision}` : `v${from}`}.zip`;

/** The Export tab of one artifact; the stage makes a new one for each artifact and each person. */
export class ExportPanel {
	/** The artifact's published versions, oldest first. */
	#versions: Array<Pick<AppVersionV1, 'version' | 'changelog'>> = [];
	/**
	 * What Download exports: the draft, or a version by its number, as the person chose; null until they choose, for
	 * the newest version, or the draft when there is none (phase 8's Trial B: the published version was expected).
	 */
	#from: 'draft' | number | null = null;
	/** An export is being written, so a second press waits for it. */
	#exporting = false;
	/** Counts reads of the versions, so an older answer never overwrites a newer one. */
	#reads = 0;
	/** The hosted lane, where a version may be offered to the team: `app-team-list` answers there alone. */
	#team = false;

	readonly host: ExportHost;
	readonly artifact: string;

	constructor(host: ExportHost, artifact: string) {
		this.host = host;
		this.artifact = artifact;
	}

	/** Read the versions again; a refused read is said, and leaves the draft alone to export. */
	async read(): Promise<void> {
		const mine = ++this.#reads;
		const [answer, team] = (await Promise.all([
			this.host.kernel.call('app-version-list', { artifact: this.artifact }),
			this.host.kernel.call('app-team-list', {}),
		])) as [Answer<{ versions: Array<Pick<AppVersionV1, 'version' | 'changelog'>> }>, Answer];
		if (mine !== this.#reads) return;
		this.#team = team.success;
		if (!answer.success) this.host.say(this.host.failed(answer));
		this.#versions = answer.success ? (answer.data?.versions ?? []) : [];
		if (typeof this.#from === 'number' && !this.#versions.some((v) => v.version === this.#from))
			this.#from = null;
	}

	/** What Download exports now: the person's choice, or the newest version, or the draft. */
	#chosen(): 'draft' | number {
		return this.#from ?? this.#versions.at(-1)?.version ?? 'draft';
	}

	/**
	 * The tab's content (11.1, 11.3): what to export, the draft (as it is, checked or not, as `app-export` gives it) or a
	 * version, newest first, the newest chosen until the person chooses; Download; and promotion's steps.
	 */
	render(record: AppArtifactMetadataV1): HTMLElement[] {
		const from = el('select', { id: 'builder-export-from', name: 'from' }) as HTMLSelectElement;
		from.append(
			el('option', { value: 'draft' }, `The draft, revision ${record.revision}`),
			...[...this.#versions]
				.reverse()
				.map((v) =>
					el('option', { value: String(v.version) }, `Version ${v.version}: ${v.changelog}`)
				)
		);
		const chosen = this.#chosen();
		from.value = String(chosen);
		from.addEventListener('change', () => {
			this.#from = from.value === 'draft' ? 'draft' : Number(from.value);
			// Offer to the team shows for a version alone.
			if (this.#team) this.host.rerender();
		});
		const save = this.host.button('Download .zip', () => this.run(), true);
		save.id = 'builder-do-export';
		if (this.#exporting) save.setAttribute('aria-disabled', 'true');
		const offer = this.host.button('Offer to the team', () => this.offer());
		offer.id = 'builder-do-offer';
		return [
			el(
				'p',
				{ class: 'meta' },
				`A package folder, ${zipFolder(record.instance)}, with package.json and vite.config.js. In it, run vite build, then loam app check and loam app pack.`
			),
			el('label', { for: 'builder-export-from' }, 'What to export'),
			el('div', { class: 'row' }, from, save, ...(this.#team && chosen !== 'draft' ? [offer] : [])),
			el(
				'section',
				{ class: 'promote', 'aria-labelledby': 'builder-promote' },
				el('h3', { id: 'builder-promote', tabindex: '-1' }, 'Promote'),
				el(
					'p',
					{},
					'Promotion to a frame or native app happens outside the builder, in review. Nothing here changes how this app runs.'
				),
				el(
					'ol',
					{},
					el('li', {}, 'Download the version to promote as a .zip.'),
					el(
						'li',
						{},
						'Review it in a repository. Rewrite its view against the DOM if you want, and set runtime = "frame" under [view] in loam-app.toml.'
					),
					el('li', {}, 'Run vite build, then loam app check and loam app pack.'),
					el(
						'li',
						{},
						"The deployer adds it to the deployment, or the desktop's owner installs it through the trusted host."
					)
				)
			),
		];
	}

	/** `app-publish-team` of the version chosen (10.5), shown only for one: it waits for an owner in the Team view. */
	async offer(): Promise<void> {
		const host = this.host;
		const answer = (await host.kernel.call('app-publish-team', {
			artifact: this.artifact,
			version: this.#chosen(),
		})) as Answer;
		if (host.active()) host.say(answer.success ? 'Offered to the team' : host.failed(answer));
	}

	/** `app-export` of the draft or the version chosen, written as a `.zip` in the page and saved (11.1). */
	async run(): Promise<void> {
		const host = this.host;
		const record = host.record();
		if (!record || record.id !== this.artifact || this.#exporting) return;
		const from = this.#chosen();
		this.#exporting = true;
		host.say('Exporting…');
		host.rerender();
		try {
			const answer = (await host.kernel.call<{ files: Record<string, string> }>(
				'app-export',
				from === 'draft' ? { artifact: record.id } : { artifact: record.id, version: from }
			)) as Answer<{ files: Record<string, string> }>;
			// The person opened another artifact, left, or another person came meanwhile: nothing is saved or said.
			if (!host.active()) return;
			if (!answer.success || !answer.data) return host.say(host.failed(answer));
			const filename = exportFilename(record.instance, from, record.revision);
			let bytes: Uint8Array;
			try {
				bytes = zipFiles(zipFolder(record.instance), answer.data.files);
			} catch (cause) {
				reportError(cause);
				return host.say(
					'A file of this export cannot go in an archive. Export it with app-export instead.'
				);
			}
			download(filename, bytes);
			host.say(`Downloaded ${filename}`);
		} finally {
			this.#exporting = false;
			if (host.active()) host.rerender();
		}
	}
}

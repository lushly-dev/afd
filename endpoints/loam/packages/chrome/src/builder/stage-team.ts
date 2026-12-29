/**
 * @fileoverview The builder's Team view (phase 7 specification, 10.5; step 11), at `<workspace>/~/builder/team`, a chunk
 * of its own loaded when the path first names it, measured by its own row beside the section's `builder` chunk (14.2).
 * It lists `app-team-list`'s versions: the person's own offers with Withdraw, and for an owner each pending one with
 * Review, which opens the approval view: the changelog, the commands and grants, `app-version-files`' check report,
 * the bundles' sizes and the digest, and the files against the last approved version of the same app, with Approve and
 * Decline (a reason); each approved version has Install (step 12), whose grant review the shell shows, and for an owner
 * Revoke (step 13): a reason, then a confirmation that names what it stops. A version's title, changelog and files are
 * their author's (3.7): text, never markup.
 */

import type { AppCheckReportV1, LoamKernel, TeamVersionV1 } from '@lushly-dev/loam-kernel';

interface Answer<T = unknown> {
	success: boolean;
	data?: T;
	error?: { code?: string; message?: string; suggestion?: string };
}

/** A failure in words: its message and what to do, never a code alone, as the builder says one. */
const failed = (answer: Answer): string =>
	[answer.error?.message ?? 'That did not work', answer.error?.suggestion]
		.filter(Boolean)
		.join('. ');

interface VersionFiles {
	version: TeamVersionV1;
	report: AppCheckReportV1;
	files: Record<string, string>;
	/** The version the server compares it with, for its warning and for the files below alike. */
	baseline?: number;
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

/** One of the shell's action buttons, as the builder makes them. */
function button(label: string, run: () => unknown, primary = false): HTMLButtonElement {
	const made = el(
		'button',
		{ type: 'button', class: primary ? 'action primary' : 'action' },
		label
	) as HTMLButtonElement;
	made.addEventListener('click', () => void run());
	return made;
}

/** A version's state in words: revoked first, then its approval. */
export const teamState = (version: Pick<TeamVersionV1, 'approval' | 'revoked'>): string =>
	version.revoked
		? 'Revoked'
		: ((
				{
					pending: 'Waiting for an owner',
					approved: 'Approved',
					declined: 'Declined',
					withdrawn: 'Withdrawn',
					none: 'Not offered',
				} as Record<string, string>
			)[version.approval.state] ?? version.approval.state);

/** Bytes in words, to a tenth of a KiB. */
export const sizeWords = (bytes: number): string =>
	bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KiB`;

/** The most lines the diff compares in one file: beyond, it says the file changed. */
const DIFF_CELLS = 4_000_000;

/**
 * One file's lines against another's, as a unified diff's body: each changed line marked `+` or `-`, with up to two
 * unchanged lines around it, and `…` between the runs it leaves out. Undefined when the files are too long to compare.
 */
export function lineDiff(before: string, after: string): string[] | undefined {
	const a = before.split('\n');
	const b = after.split('\n');
	if (a.length * b.length > DIFF_CELLS) return undefined;
	// The longest common subsequence's lengths, from the ends.
	const width = b.length + 1;
	const lengths = new Uint32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			lengths[i * width + j] =
				a[i] === b[j]
					? (lengths[(i + 1) * width + j + 1] as number) + 1
					: Math.max(lengths[(i + 1) * width + j] as number, lengths[i * width + j + 1] as number);
	const lines: Array<[' ' | '-' | '+', string]> = [];
	let i = 0;
	let j = 0;
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			lines.push([' ', a[i] as string]);
			i++;
			j++;
		} else if (
			j < b.length &&
			(i === a.length ||
				(lengths[i * width + j + 1] as number) > (lengths[(i + 1) * width + j] as number))
		)
			// A removal before the addition that replaces it, as a unified diff shows them.
			lines.push(['+', b[j++] as string]);
		else lines.push(['-', a[i++] as string]);
	}
	const near = (at: number) =>
		lines.slice(Math.max(0, at - 2), at + 3).some(([mark]) => mark !== ' ');
	const shown: string[] = [];
	let skipped = false;
	for (const [at, [mark, text]] of lines.entries()) {
		if (mark === ' ' && !near(at)) {
			if (!skipped) shown.push('…');
			skipped = true;
			continue;
		}
		skipped = false;
		shown.push(`${mark} ${text}`);
	}
	return shown;
}

/**
 * What the approval view shows of one file: a changed one's lines against the old, an added one's marked `+`, a removed
 * one's marked `-`; one too long to compare whole, as the version holds it, so the owner approves what they can read.
 */
export function changeText(
	change: string,
	old: string,
	now: string
): { note?: string; text: string } {
	const added = change === 'added';
	const lines =
		added || change === 'removed'
			? (added ? now : old).split('\n').map((line) => `${added ? '+' : '-'} ${line}`)
			: lineDiff(old, now);
	return lines ? { text: lines.join('\n') } : { note: 'Too long to compare; in full:', text: now };
}

/** Each path of either version, with what happened to it, in path order. */
export function fileChanges(
	before: Record<string, string> | undefined,
	after: Record<string, string>
): Array<{ path: string; change: 'added' | 'removed' | 'changed' | 'unchanged' }> {
	const old = before ?? {};
	return [...new Set([...Object.keys(old), ...Object.keys(after)])].sort().map((path) => ({
		path,
		change: !(path in old)
			? 'added'
			: !(path in after)
				? 'removed'
				: old[path] === after[path]
					? 'unchanged'
					: 'changed',
	}));
}

const STYLES = `
	.team,
	.versions > li,
	.review {
		display: grid;
		align-content: start;
		gap: var(--violet-space-stack-group);
	}
	.versions > li {
		gap: var(--violet-space-stack-tight);
		padding: var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-border-subtle);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-surface-card);
		overflow-wrap: anywhere;
	}
	.change {
		font-family: var(--violet-font-family-mono);
	}
	@media (forced-colors: active) {
		.versions > li {
			border-color: CanvasText;
		}
	}
`;

const adopted = new WeakSet<ShadowRoot>();

/** The view's rules, after the section's own, once per shadow root. */
function adoptTeamStyles(root: ShadowRoot): void {
	if (adopted.has(root)) return;
	adopted.add(root);
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(STYLES);
	root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
}

/** The Team view; the builder makes a new one each time the path names it, in its shadow root. */
export class TeamView {
	readonly element: HTMLElement;
	readonly #kernel: LoamKernel;
	#versions: TeamVersionV1[] = [];
	#me: { id: string; owner: boolean } = { id: '', owner: false };
	/** The version whose approval view is open, by its id. */
	#reviewing: string | null = null;
	#review: { files: VersionFiles; before?: VersionFiles | undefined } | null = null;
	/** The approved version whose Revoke form is open, by its id, and the reason typed so far (10.5). */
	#revoking: string | null = null;
	#revokeReason = '';
	#note = 'Loading…';
	#reads = 0;
	#status: HTMLElement;
	#body: HTMLElement;

	constructor(kernel: LoamKernel, root: ShadowRoot) {
		this.#kernel = kernel;
		adoptTeamStyles(root);
		this.#status = el('p', { class: 'status', role: 'status' });
		this.#body = el('div', { class: 'team' });
		this.element = el(
			'section',
			{ class: 'team', 'aria-labelledby': 'builder-team' },
			el('h2', { id: 'builder-team', tabindex: '-1' }, 'Team apps'),
			el(
				'p',
				{ class: 'meta' },
				"Versions offered to your workspace's team. An owner approves each one before the team can install it."
			),
			this.#status,
			this.#body
		);
		// The copy changes when a settle lands (10.5), and with an answer here: either reads the list again.
		// Out of the stage, it lets the subscription go at the next event.
		const unsubscribe = kernel.subscribe((event) => {
			if (!this.element.isConnected) return unsubscribe();
			// A new view for the next person, with nothing of the last one's in it.
			if (event.actorChanged) this.element.replaceWith(new TeamView(kernel, root).element);
			else if (event.success && event.mutation) void this.read();
		});
		void this.read();
	}

	#say(text: string): void {
		this.#status.textContent = text;
	}

	/** Read the copy and the person, then draw; a later read wins. */
	async read(): Promise<void> {
		const kernel = this.#kernel;
		const mine = ++this.#reads;
		const [list, me] = (await Promise.all([
			kernel.call('app-team-list', {}),
			kernel.call('account-get'),
		])) as [
			Answer<{ versions: TeamVersionV1[] }>,
			Answer<{ id: string; workspace: { owner: boolean } }>,
		];
		if (mine !== this.#reads) return;
		this.#versions = list.success ? (list.data?.versions ?? []) : [];
		this.#note = list.success
			? 'Nothing has been offered to the team yet. Offer a version from its Export tab.'
			: failed(list);
		// A read that failed says nothing new of the person: an owner keeps their buttons, and the focus on one.
		if (me.data) this.#me = { id: me.data.id, owner: me.data.workspace.owner };
		// An approval view whose version is no longer pending, or no longer shown, closes.
		const open = this.#versions.find((each) => each.id === this.#reviewing);
		if (open?.approval.state !== 'pending' || open.revoked) this.#close();
		this.render();
	}

	render(): void {
		const focused = (this.element.getRootNode() as ShadowRoot).activeElement as HTMLElement | null;
		const refocus = focused && this.element.contains(focused) ? focused.id : '';
		if (this.#reviewing !== null && this.#review) {
			this.#body.replaceChildren(this.#renderReview(this.#review));
		} else if (this.#versions.length === 0) {
			this.#body.replaceChildren(el('p', { class: 'empty' }, this.#note));
		} else {
			this.#body.replaceChildren(
				el(
					'ul',
					{ class: 'versions', 'aria-label': 'Team versions' },
					...this.#versions.map((v) => this.#item(v))
				)
			);
		}
		if (refocus) this.element.querySelector<HTMLElement>(`#${CSS.escape(refocus)}`)?.focus();
	}

	#item(version: TeamVersionV1): HTMLElement {
		const key = version.id.replace(/[^a-z0-9]/gi, '-');
		const actions: HTMLElement[] = [];
		const pending = version.approval.state === 'pending' && !version.revoked;
		if (pending && this.#me.owner) {
			const review = button('Review', () => this.#open(version), true);
			review.id = `team-review-${key}`;
			actions.push(review);
		}
		// Install (step 12) runs `app-install` naming the version, whose grant review the shell shows first (10.7).
		if (version.approval.state === 'approved' && !version.revoked) {
			const install = button('Install', () =>
				this.#answer('app-install', version, {}, 'Installed')
			);
			install.id = `team-install-${key}`;
			actions.push(install);
		}
		if (pending && version.publishedBy === this.#me.id) {
			const withdraw = button('Withdraw', () =>
				this.#answer('app-publish-withdraw', version, {}, 'Withdrawn')
			);
			withdraw.id = `team-withdraw-${key}`;
			actions.push(withdraw);
		}
		// Revoke (step 13), an owner's: a reason, then a confirmation that says what it stops (10.5, 10.6).
		const live = version.approval.state === 'approved' && !version.revoked;
		const revoking = live && this.#me.owner && this.#revoking === version.id;
		if (live && this.#me.owner && !revoking) {
			const revoke = button('Revoke', () => {
				this.#revoking = version.id;
				this.#revokeReason = '';
				this.render();
				this.element.querySelector<HTMLElement>(`#team-revoke-reason-${key}`)?.focus();
			});
			revoke.id = `team-revoke-${key}`;
			actions.push(revoke);
		}
		return el(
			'li',
			{},
			el('h3', {}, `${version.title} · Version ${version.version}`),
			el(
				'p',
				{ class: 'meta' },
				`${version.instance} · ${teamState(version)}${version.publishedBy === this.#me.id ? ' · Offered by you' : ''}`
			),
			el('p', {}, version.changelog),
			...(version.approval.state === 'declined' && version.approval.reason
				? [el('p', {}, `Declined: ${version.approval.reason}`)]
				: []),
			...(actions.length > 0 ? [el('div', { class: 'row' }, ...actions)] : []),
			...(revoking ? this.#revokeForm(version, key) : [])
		);
	}

	/** The Revoke form of `version`: why, and the confirmation, which names what revoking stops (10.6). */
	#revokeForm(version: TeamVersionV1, key: string): HTMLElement[] {
		const field = el('input', {
			id: `team-revoke-reason-${key}`,
			name: 'reason',
			maxlength: '500',
			autocomplete: 'off',
			'aria-describedby': `team-revoke-note-${key}`,
		}) as HTMLInputElement;
		field.value = this.#revokeReason;
		field.addEventListener('input', () => {
			this.#revokeReason = field.value;
			field.removeAttribute('aria-invalid');
		});
		const confirm = button('Revoke for everyone', () => {
			const text = field.value.trim();
			if (text === '') {
				field.setAttribute('aria-invalid', 'true');
				this.#say('Say why you revoke it');
				return field.focus();
			}
			return this.#answer('app-revoke', version, { reason: text }, 'Revoked');
		});
		confirm.id = `team-do-revoke-${key}`;
		const cancel = button('Cancel', () => {
			this.#revoking = null;
			this.render();
			this.element.querySelector<HTMLElement>(`#team-revoke-${key}`)?.focus();
		});
		cancel.id = `team-revoke-cancel-${key}`;
		return [
			el('label', { for: field.id }, 'Why revoke it'),
			el(
				'p',
				{ class: 'meta', id: `team-revoke-note-${key}` },
				`Every install of version ${version.version} stops, in every browser of the team, yours included. This cannot be undone.`
			),
			el('div', { class: 'row' }, field, confirm, cancel),
		];
	}

	/**
	 * The approval view of `version`: its files, then those of the version it is compared with. False, with the reason
	 * said, when either could not be read: nothing opened.
	 */
	async #open(version: TeamVersionV1): Promise<boolean> {
		const kernel = this.#kernel;
		this.#say('Loading…');
		const read = (number: number) =>
			kernel.call('app-version-files', {
				artifact: version.artifact,
				version: number,
			}) as Promise<Answer<VersionFiles>>;
		const files = await read(version.version);
		if (!files.success || !files.data) {
			this.#say(failed(files));
			return false;
		}
		const { baseline } = files.data;
		const before = baseline === undefined ? undefined : await read(baseline);
		// Without the last approved version's files the comparison would read as a first version: say so, open nothing.
		if (before && !before.data) {
			this.#say(`Could not read version ${baseline} to compare. ${failed(before)}`);
			return false;
		}
		this.#say('');
		this.#reviewing = version.id;
		this.#review = { files: files.data, before: before?.data };
		this.render();
		this.element.querySelector<HTMLElement>('#team-review-heading')?.focus();
		return true;
	}

	#close(): void {
		this.#reviewing = null;
		this.#review = null;
	}

	/** The list again, at `version`'s Review button. */
	#toList(version: TeamVersionV1): void {
		this.#close();
		this.render();
		const id = `team-review-${version.id.replace(/[^a-z0-9]/gi, '-')}`;
		this.element.querySelector<HTMLElement>(`#${id}`)?.focus();
	}

	#renderReview({
		files,
		before,
	}: {
		files: VersionFiles;
		before?: VersionFiles | undefined;
	}): HTMLElement {
		const version = files.version;
		const report = files.report;
		const list = (label: string, items: string[]) =>
			items.length === 0
				? el('p', { class: 'meta' }, `No ${label.toLowerCase()}.`)
				: el('ul', { 'aria-label': label }, ...items.map((item) => el('li', {}, item)));
		const findings = [
			...report.refusals.map((each) => ['Refusal', each] as const),
			...report.warnings.map((each) => ['Warning', each] as const),
		].map(([kind, finding]) =>
			el(
				'li',
				{ class: 'finding', 'data-kind': kind === 'Refusal' ? 'refusal' : 'warning' },
				el('p', {}, el('span', { class: 'code' }, finding.code), ` · ${kind}`),
				el('p', {}, finding.message)
			)
		);
		const changes = fileChanges(before?.files, files.files).filter(
			(each) => each.change !== 'unchanged'
		);
		const diffs = changes.map(({ path, change }) => {
			const shown = changeText(change, before?.files[path] ?? '', files.files[path] ?? '');
			return el(
				'li',
				{},
				el('p', {}, el('span', { class: 'change' }, path), ` · ${change}`),
				...(shown.note ? [el('p', { class: 'meta' }, shown.note)] : []),
				el('pre', { tabindex: '0', 'aria-label': `${path}, ${change}` }, shown.text)
			);
		});
		const reason = el('input', {
			id: 'team-decline-reason',
			name: 'reason',
			maxlength: '500',
			autocomplete: 'off',
		}) as HTMLInputElement;
		const approve = button(
			'Approve',
			() => this.#answer('app-publish-approve', version, { baseline: files.baseline }, 'Approved'),
			true
		);
		approve.id = 'team-do-approve';
		const decline = button('Decline', () => {
			const text = reason.value.trim();
			if (text === '') {
				reason.setAttribute('aria-invalid', 'true');
				this.#say('Say why you decline it');
				return reason.focus();
			}
			return this.#answer('app-publish-decline', version, { reason: text }, 'Declined');
		});
		decline.id = 'team-do-decline';
		const back = button('Back to the list', () => this.#toList(version));
		back.id = 'team-do-back';
		return el(
			'section',
			{ class: 'review', 'aria-labelledby': 'team-review-heading' },
			el(
				'h3',
				{ id: 'team-review-heading', tabindex: '-1' },
				`Review ${version.title} · Version ${version.version}`
			),
			el('p', {}, version.changelog),
			el('h3', {}, 'Commands'),
			list('Commands', version.commands),
			el('h3', {}, 'Grants'),
			list('Grants', version.grants),
			el('h3', {}, 'Check'),
			el(
				'p',
				{},
				`${report.refusals.length} refusals and ${report.warnings.length} warnings on the server's check`
			),
			...(findings.length > 0 ? [el('ul', { 'aria-label': 'Findings' }, ...findings)] : []),
			el('h3', {}, 'Size and digest'),
			el(
				'p',
				{ class: 'meta' },
				[
					`Files ${sizeWords(version.sizes.files)}`,
					...(version.sizes.view !== undefined ? [`view ${sizeWords(version.sizes.view)}`] : []),
					...(version.sizes.handlers !== undefined
						? [`handlers ${sizeWords(version.sizes.handlers)}`]
						: []),
				].join(' · ')
			),
			el('p', { class: 'code' }, version.digest),
			el(
				'h3',
				{},
				before
					? `Changes since version ${before.version.version}`
					: 'Files, the first approved version'
			),
			changes.length === 0
				? el('p', { class: 'meta' }, 'No file changed.')
				: el('ul', { 'aria-label': 'Changed files' }, ...diffs),
			el('div', { class: 'row' }, approve, back),
			el('label', { for: 'team-decline-reason' }, 'Why decline it'),
			el('div', { class: 'row' }, reason, decline)
		);
	}

	/**
	 * Approve, decline, withdraw, revoke or install `version`: the server or the install answers (10.4, 10.6, 10.7), and
	 * the list reads again.
	 */
	async #answer(
		command:
			| 'app-publish-approve'
			| 'app-publish-decline'
			| 'app-publish-withdraw'
			| 'app-revoke'
			| 'app-install',
		version: TeamVersionV1,
		more: Record<string, unknown>,
		done: string
	): Promise<void> {
		const answer = (await this.#kernel.call(command, {
			artifact: version.artifact,
			version: version.version,
			...more,
		})) as Answer;
		// Another version was approved or revoked since this review opened: it is shown again, against that one (D266).
		if (answer.error?.code === 'APP_LEVELS_CHANGED' && command === 'app-publish-approve') {
			// The old one goes first: it can be approved neither while the new one is read nor when that fails.
			this.#toList(version);
			if (await this.#open(version))
				this.#say(`${answer.error.message}. If that is right, approve it again.`);
			return;
		}
		if (!answer.success) return this.#say(failed(answer));
		this.#say(`${done}: ${version.instance} version ${version.version}`);
		this.#revoking = null;
		this.#close();
		await this.read();
		this.element.querySelector<HTMLElement>('#builder-team')?.focus();
	}
}

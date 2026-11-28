/**
 * @fileoverview A view editor's move where the browser has no `moveBefore` (documents specification, 5.6;
 * Status, step 12's deviation 7), in a chunk of its own that loads only then: moving its frame would reload its
 * view and lose a draft, which only the person's Discard may (step 10's deviation 16). The controller holds the
 * frame where it is; this saves it first, on the person's own move alone. Saved, the frame moves, and its view
 * shows what it saved. Not saved, the chrome moves the tab back, as it repairs another's close of an unsaved
 * tab: to the group it left, or, when that group went with it, to a new one, which this frame's held group
 * becomes, so nothing moves and the tab keeps its draft and its mark; a `danger` toast says why. Where that move
 * back is refused too, the tab's new group shows `loam-editor-held` in its place: Move back, or Save, which saves
 * the draft and moves the editor to its tab (the final re-check's S-1).
 */

import { css, FASTElement, html, Observable, observable } from '@lushly-dev/fast-element';
import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { LoamEditorFrame } from './editor-frame.js';
import type { LoamEditorGroup } from './editor-group.js';
import type { EditorReadV1, Life, notSaved, place } from './editor-parts.js';

export interface ViewMove {
	frame: LoamEditorFrame;
	/** The group its frame is in, which its tab left. */
	from: LoamEditorGroup;
	life: Life;
	kernel: LoamKernel;
	/** Its save, which only the person's own move asks for: another's never saves the person's draft (T-S2). */
	save(): Promise<boolean>;
	/** Whether the person moved it, by the tab's menu, or chose Save in its placeholder. */
	person: boolean;
	/**
	 * Whether it is a kept draft reopened in a tab of another group rather than a move: it stays, and its tab
	 * comes to it, as after another's move (#3074).
	 */
	reopen?: boolean;
	/** Whether the frame is still its tab's, shown or parked. */
	live(): boolean;
	/** The group its tab is in now. */
	into(): LoamEditorGroup | undefined;
	/** The state rendered, and the controller's groups and the groups it holds. */
	state(): { groups: Array<{ id: string }> } | null;
	groups: Map<string, LoamEditorGroup>;
	holding: Set<HTMLElement>;
	sync(): Promise<void>;
	/** The controller's, passed so this chunk parts no chunk of the editor's. */
	place: typeof place;
	notSaved: typeof notSaved;
}

export async function moveAfterSave(move: ViewMove): Promise<void> {
	const { frame, life, kernel, place, notSaved } = move;
	// Saved again while an edit landed during the save, so the move never reloads what no save wrote (S3).
	let before = life.edits;
	let saved = move.person && (await move.save());
	while (saved && life.edits !== before && move.live()) {
		before = life.edits;
		saved = await move.save();
	}
	if (!move.live()) {
		life.moving = false;
		return;
	}
	const into = move.into();
	if (saved && into) {
		life.moving = false;
		// A reload the controller makes on purpose, with every edit saved: invariant 15 knows it by these two.
		life.reloads = (life.reloads ?? 0) + 1;
		life.savedEdits = before;
		place(frame, into);
	} else if (!saved) {
		// Still moving until its tab is back, or held: a render meanwhile would otherwise start a second move back of
		// the same editor, and a second new group, whose element moving past this one reloads its view (#3074).
		const back = await moveBack(move);
		// A move back refused, or landing in a group that already was: the frame stays where it is, its draft kept,
		// and the tab's group shows a placeholder until the tab moves, which saves first or is refused again; never
		// moved unsaved (N2, S-1). Held before the toast's wait, so no render in it moves the editor.
		// The groups drawn first, so the placeholder goes in the group the tab is in now.
		if (!back) await move.sync();
		const now = back ? undefined : move.into();
		if (now?.isConnected) hold(move, now);
		life.moving = false;
		await kernel.call(
			'toast-show',
			notSaved(
				frame.title,
				new Error(
					!back
						? 'its tab could not go back to its group, so its changes are held there: move it back, or save it'
						: move.reopen
							? 'it reopens in its own group, since moving it would lose its unsaved changes in this browser'
							: move.person
								? 'it stays in its group, since a move would lose its changes in this browser'
								: "it stays in its group, since another's move would lose its unsaved changes in this browser"
				)
			)
		);
		if (!back) return;
	} else life.moving = false;
	await move.sync();
}

/**
 * The tab back to its frame's group, or, when that group went with it, to a new one, which the frame's held
 * group becomes; whether the tab is now with its frame. A full area answers `new` with its last group, which
 * already holds tabs of its own: the frame's group is then no group's, and the tab is held there (S-1; #3074).
 */
async function moveBack(move: ViewMove): Promise<boolean> {
	const { frame, from, kernel } = move;
	const groups = new Set(move.state()?.groups.map((group) => group.id));
	const kept = groups.has(from.group);
	const back = await kernel.call<{ group: string }>(
		'editor-move',
		{ tab: frame.tab, group: kept ? from.group : 'new' },
		{ scope: frame.record?.scope }
	);
	if (!back.success || !back.data) return false;
	if (kept) return true;
	const id = back.data.group;
	// Group ids are never reused, so one the state rendered before this call already held tabs; one it lacks may
	// still be another call's, made meanwhile, so the kernel says what that group holds now: only this tab.
	if (groups.has(id)) return false;
	const read = await kernel.call<EditorReadV1>('editor-get', {}, { scope: frame.record?.scope });
	const target = read.data?.groups.find((group) => group.id === id);
	if (!target || target.tabs.some((tab) => tab.id !== frame.tab)) return false;
	// A render that ran before this answer drew the new group itself: that element holds this tab's strip and
	// nothing else, and goes, so no group the area counts stands in this one's place; its focus, if it had it,
	// follows. One that holds any editor or placeholder is no new group's, and the tab is held instead.
	const drawn = move.groups.get(id);
	if (
		drawn &&
		drawn !== from &&
		(drawn.querySelector('loam-editor-frame, loam-editor-held') ||
			drawn.tabs.some((tab) => tab.id !== frame.tab))
	)
		return false;
	const focused = !!drawn?.matches(':focus-within');
	if (drawn && drawn !== from) drawn.remove();
	from.hidden = false;
	delete from.dataset.held;
	from.group = id;
	move.holding.delete(from);
	move.groups.set(id, from);
	if (focused) void move.sync().then(() => from.tabButton(frame.tab)?.focus());
	return true;
}

/** Stand in for a held view editor in its tab's group, which now holds its tab but not its frame (S-1). */
function hold(move: ViewMove, group: LoamEditorGroup): void {
	if (!customElements.get(heldDefinition.name)) LoamEditorHeld.define(heldDefinition);
	move.life.refused = group.group;
	const held = group.ownerDocument.createElement(heldDefinition.name) as LoamEditorHeld;
	held.move = move;
	held.group = group;
	held.dataset.tab = move.frame.tab;
	group.append(held);
}

const template = html<LoamEditorHeld>`
	<div class="held" role="group" aria-label="${(x) => `${x.move?.frame.title ?? 'Document'}, held`}">
		<p role="status">${(x) => x.message}</p>
		<div class="actions">
			<button class="action" type="button" ?disabled="${(x) => x.busy}" @click="${(x) => x.back()}">
				Move back
			</button>
			<button
				class="action primary"
				type="button"
				?disabled="${(x) => x.busy}"
				@click="${(x) => x.save()}"
			>
				Save
			</button>
		</div>
	</div>
`;

const styles = css`
	:host {
		display: block;
		flex: 1 1 auto;
		padding: var(--violet-space-layout-page);
		color: var(--violet-color-text-primary);
	}
	:host([hidden]) {
		display: none;
	}
	.held {
		display: grid;
		justify-items: start;
		gap: var(--violet-space-stack-section);
	}
	p {
		margin: 0;
		font-size: var(--violet-type-body-size);
		line-height: var(--violet-type-body-line);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--violet-space-inline-tight);
	}
	.action {
		box-sizing: border-box;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-block-size: var(--violet-size-target-natural);
		min-inline-size: var(--violet-size-target-natural);
		padding-block: 0;
		padding-inline: var(--violet-space-inline-group);
		border: 1px solid var(--violet-color-action-secondary-border);
		border-radius: var(--violet-radius-control);
		background: var(--violet-color-action-secondary-background);
		color: var(--violet-color-action-secondary-text);
		font: inherit;
		font-size: var(--violet-type-label-size);
		line-height: var(--violet-type-label-line);
		font-weight: var(--violet-type-label-weight);
		cursor: pointer;
		transition:
			background-color var(--violet-duration-fast) var(--violet-easing-standard),
			color var(--violet-duration-fast) var(--violet-easing-standard),
			border-color var(--violet-duration-fast) var(--violet-easing-standard),
			box-shadow var(--violet-duration-fast) var(--violet-easing-standard);
	}
	.action:not(:disabled):hover {
		background: var(--violet-color-action-secondary-hover);
	}
	.action:not(:disabled):active {
		background: var(--violet-color-action-secondary-pressed);
	}
	.action.primary {
		border-color: transparent;
		background: var(--violet-color-action-primary-background);
		color: var(--violet-color-action-primary-text);
		box-shadow: var(--violet-shadow-control);
	}
	.action.primary:not(:disabled):hover {
		background: var(--violet-color-action-primary-hover);
	}
	.action.primary:not(:disabled):active {
		background: var(--violet-color-action-primary-pressed);
		box-shadow: none;
	}
	.action:disabled {
		opacity: 0.55;
		border-color: var(--violet-color-action-secondary-border);
		cursor: not-allowed;
		background: var(--violet-color-action-secondary-background);
		color: var(--violet-color-action-secondary-text);
		box-shadow: none;
	}
	.action:focus-visible {
		outline: var(--violet-shell-size-focus) solid var(--violet-color-focus-ring);
		outline-offset: var(--violet-space-inline-hairline);
	}
	@media (prefers-reduced-motion: reduce) {
		.action {
			transition: none;
		}
	}
	@media (forced-colors: active) {
		.action,
		.action.primary {
			background: ButtonFace;
			color: ButtonText;
			box-shadow: none;
			border-color: ButtonText;
		}
		.action:not(:disabled):hover,
		.action:not(:disabled):active,
		.action.primary:not(:disabled):hover,
		.action.primary:not(:disabled):active {
			border-color: Highlight;
			background: Highlight;
			color: HighlightText;
		}
		.action:focus-visible {
			outline-color: Highlight;
		}
		.action:disabled,
		.action.primary:disabled {
			border-color: GrayText;
			background: ButtonFace;
			color: GrayText;
		}
	}
`;

/**
 * `loam-editor-held`: shown while its tab is its group's active one, and gone once the tab leaves the group or
 * its frame is no longer held. Its words go into a live region once it is in the page, so they are announced.
 */
export class LoamEditorHeld extends FASTElement {
	declare message: string;
	declare busy: boolean;
	move?: ViewMove;
	group?: LoamEditorGroup;
	#watch = { handleChange: () => this.#check() };

	constructor() {
		super();
		this.message = '';
		this.busy = false;
	}

	override connectedCallback(): void {
		super.connectedCallback();
		if (this.group) Observable.getNotifier(this.group).subscribe(this.#watch, 'tabs');
		this.#check();
		requestAnimationFrame(() => {
			this.message = `${this.move?.frame.title}'s unsaved changes are held in its other group. Move it back to keep editing, or save it here.`;
		});
	}

	override disconnectedCallback(): void {
		super.disconnectedCallback();
		if (this.group) Observable.getNotifier(this.group).unsubscribe(this.#watch, 'tabs');
	}

	#check(): void {
		const move = this.move as ViewMove;
		const tab = this.group?.tabs.find((each) => each.id === move.frame.tab);
		if (!tab || move.life.refused !== this.group?.group || !move.live()) this.remove();
		else this.hidden = !tab.active;
	}

	/** The tab back to its frame's group, where its editor is; refused, a toast says so and this stays. */
	async back(): Promise<void> {
		const move = this.move as ViewMove;
		this.busy = true;
		// Held while its tab moves, as `moveAfterSave` holds it, so no render meanwhile starts another move (#3074).
		move.life.moving = true;
		let moved = false;
		try {
			moved = await moveBack(move);
		} finally {
			move.life.moving = false;
			this.busy = false;
		}
		if (!moved) {
			await move.kernel.call('toast-show', {
				message: `${move.frame.title} could not move back to its group: move another tab out of it first`,
				tone: 'danger',
			});
			return;
		}
		await move.sync();
		move.from.tabButton(move.frame.tab)?.focus();
	}

	/** The draft saved, as the person's own move saves it, and its editor moved to its tab. */
	async save(): Promise<void> {
		const move = this.move as ViewMove;
		const into = move.into();
		if (!into) return;
		move.life.refused = undefined;
		move.life.moving = true;
		this.remove();
		await moveAfterSave({ ...move, person: true, reopen: false });
		into.tabButton(move.frame.tab)?.focus();
	}
}
observable(LoamEditorHeld.prototype, 'message');
observable(LoamEditorHeld.prototype, 'busy');

const heldDefinition = { name: 'loam-editor-held', template, styles } as const;

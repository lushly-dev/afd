/**
 * @fileoverview What a person has typed or staged in the inspector and not applied, kept per
 * document, node and token until they apply or discard it, or reload the page (spec §7.5, #5849).
 * It outlives the element, which is replaced when its tab closes and opens. DOM-free.
 */
export interface StagedChange {
	/** The field's text when the change was staged. */
	text: string;
	value: string | number;
}

export interface TokenEdit {
	/** What the field shows. */
	text: string;
	/** The stored value the edit was made over. */
	original: unknown;
	staged?: StagedChange;
	/** What was last asked to be staged, until it is, is refused, or is discarded. */
	attempt?: StagedChange;
	/** The stored value is no longer `original`. */
	conflict?: boolean;
}

export interface NodeEdits {
	readonly document: string;
	readonly node: string;
	readonly tokens: Map<string, TokenEdit>;
	/** An apply was asked for and has not finished. */
	applying: boolean;
	/** Cancel has the next turn to discard the staged changes. */
	canceling: boolean;
	/** Changes asked to be staged whose preview has not returned. */
	staging: number;
	/** The last of this node's previews, applies and cancels, in every inspector showing it. */
	queue: Promise<unknown>;
	/** Told which values an apply stored, before anyone can type over them. */
	readonly watchers: Set<(written: ReadonlyMap<string, unknown>) => void>;
}

export type StagedEntry = [token: string, edit: TokenEdit, staged: StagedChange];

const editsByDocument = new Map<string, Map<string, NodeEdits>>();

export function editsFor(document: string, node: string): NodeEdits {
	let nodes = editsByDocument.get(document);
	if (!nodes) {
		nodes = new Map();
		editsByDocument.set(document, nodes);
	}
	let edits = nodes.get(node);
	if (!edits) {
		edits = {
			document,
			node,
			tokens: new Map(),
			applying: false,
			canceling: false,
			staging: 0,
			queue: Promise.resolve(),
			watchers: new Set(),
		};
		nodes.set(node, edits);
	}
	return edits;
}

/** Run `work` after the work already asked for on this node, over what that left. */
export function enqueue<T>(edits: NodeEdits, work: () => Promise<T>): Promise<T> {
	const next = edits.queue.then(work);
	edits.queue = next.catch(() => {});
	return next;
}

/** Text that is not staged, so Discard has something to discard. */
export const hasDraft = (edit: TokenEdit | undefined): boolean =>
	edit !== undefined && edit.text !== edit.staged?.text;

/** The node's staged changes, in the order they were staged. */
export function stagedEntries(edits: NodeEdits): StagedEntry[] {
	return [...edits.tokens].flatMap(([token, edit]) =>
		edit.staged ? [[token, edit, edit.staged] satisfies StagedEntry] : []
	);
}

/** Whether two lists hold the very same staged changes. */
export const sameEntries = (a: readonly StagedEntry[], b: readonly StagedEntry[]): boolean =>
	a.length === b.length &&
	a.every(([, edit, staged], index) => edit === b[index]?.[1] && staged === b[index]?.[2]);

/** Stage a change, after the ones already staged unless it replaces one. */
export function setStaged(edits: NodeEdits, token: string, staged: StagedChange): void {
	const edit = edits.tokens.get(token);
	if (!edit) return;
	if (!edit.staged) {
		edits.tokens.delete(token);
		edits.tokens.set(token, edit);
	}
	edit.staged = staged;
}

/** Drop a staged change, keeping any newer text as a draft. */
function unstage(edits: NodeEdits, token: string, edit: TokenEdit): void {
	const draft = hasDraft(edit);
	edit.staged = undefined;
	if (!draft) edits.tokens.delete(token);
}

export function cancelStaged(edits: NodeEdits): number {
	const entries = stagedEntries(edits);
	for (const [token, edit] of entries) unstage(edits, token, edit);
	return entries.length;
}

/** The sent changes are stored now: newer text is an edit over them. */
export function settleApplied(edits: NodeEdits, sent: readonly StagedEntry[]): void {
	for (const [token, edit, staged] of sent) {
		edit.original = staged.value;
		edit.conflict = false;
		if (edit.staged === staged) unstage(edits, token, edit);
	}
	const written = new Map(sent.map(([token, , { value }]) => [token, value]));
	for (const tell of edits.watchers) tell(written);
}

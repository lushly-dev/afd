/**
 * @fileoverview The page's form controls, bound by tag from `@lushly-dev/violet-elements/state-contracts.json`
 * (Controls Phase D, #2490).
 *
 * Binds the add-todo form in one call to `bindControls`, tracks which controls the copilot filled
 * via `ControlRegistry.onChange` (job 15), clears each mark when the person edits that control or
 * submits, and lets the person take back the copilot's fill via `control-restore` as a human actor
 * while keeping anything the person edited since (job 11).
 */

import { createDirectClient, type DirectClient } from '@lushly-dev/afd-client';
import type { CommandResult } from '@lushly-dev/afd-core';
import { createDirectRegistry, type DirectCommandRegistry } from '@lushly-dev/afd-server/direct';
import {
	type BindableContainer,
	bindControls,
	ControlRegistry,
	type ControlValue,
} from '@lushly-dev/afd-view-state/controls';
import { createControlCommands } from '@lushly-dev/afd-view-state/controls/commands';
import stateContracts from '@lushly-dev/violet-elements/state-contracts.json';

/** What the form shows about an agent's draft fill. */
export interface DraftFillState {
	/** Control ids currently holding a value written by the copilot. */
	readonly filledIds: readonly string[];
	/** Whether the person can take back the copilot's last fill with `control-restore`. */
	readonly canTakeBack: boolean;
}

const EMPTY_DRAFT: DraftFillState = { filledIds: [], canTakeBack: false };

interface RestoreEntry {
	readonly id: string;
	readonly rev: string;
}

interface FillRecord {
	readonly version: number;
	readonly previous: ControlValue;
	readonly rev: string;
}

interface RestoredControlItem {
	readonly id: string;
	readonly value: unknown;
	readonly rev: string;
}

interface SkippedControlItem {
	readonly id: string;
	readonly reason: string;
}

/** Skip reasons that mean the control no longer holds the copilot's draft on screen. */
const CLEARING_SKIP_REASONS = new Set(['changed', 'not-on-screen']);

function sameValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
	}
	return false;
}

function readRestoreEntries(undoArgs: unknown): RestoreEntry[] {
	if (typeof undoArgs !== 'object' || undoArgs === null) return [];
	const raw = (undoArgs as { controls?: unknown }).controls;
	if (!Array.isArray(raw)) return [];
	const entries: RestoreEntry[] = [];
	for (const item of raw) {
		if (
			typeof item === 'object' &&
			item !== null &&
			typeof (item as { id?: unknown }).id === 'string' &&
			typeof (item as { rev?: unknown }).rev === 'string'
		) {
			entries.push({
				id: (item as { id: string }).id,
				rev: (item as { rev: string }).rev,
			});
		}
	}
	return entries;
}

function readRestoreOutcome(data: unknown): {
	restored: RestoredControlItem[];
	skipped: SkippedControlItem[];
} {
	const restored: RestoredControlItem[] = [];
	const skipped: SkippedControlItem[] = [];
	if (typeof data !== 'object' || data === null) return { restored, skipped };
	const raw = data as { restored?: unknown; skipped?: unknown };
	if (Array.isArray(raw.restored)) {
		for (const item of raw.restored) {
			if (
				typeof item === 'object' &&
				item !== null &&
				typeof (item as { id?: unknown }).id === 'string' &&
				typeof (item as { rev?: unknown }).rev === 'string'
			) {
				restored.push({
					id: (item as { id: string }).id,
					value: (item as { value?: unknown }).value,
					rev: (item as { rev: string }).rev,
				});
			}
		}
	}
	if (Array.isArray(raw.skipped)) {
		for (const item of raw.skipped) {
			if (
				typeof item === 'object' &&
				item !== null &&
				typeof (item as { id?: unknown }).id === 'string' &&
				typeof (item as { reason?: unknown }).reason === 'string'
			) {
				skipped.push({
					id: (item as { id: string }).id,
					reason: (item as { reason: string }).reason,
				});
			}
		}
	}
	return { restored, skipped };
}

/**
 * The page's control registry, its `control-*` direct commands, and the draft-fill state for the
 * add-todo form.
 */
export class TodoControls {
	readonly registry = new ControlRegistry();
	readonly commands: DirectCommandRegistry;
	private readonly agent: DirectClient;
	private readonly person: DirectClient;
	private readonly filled = new Set<string>();
	/**
	 * Active copilot writes per control, oldest first. The oldest entry's `previous` is what
	 * Take back restores to; clearing marks through a submit version drops entries at or before it.
	 */
	private readonly fillsById = new Map<string, FillRecord[]>();
	/** Controls whose single `control-restore` stopped short of their oldest fill's `previous`, keyed to their fresh `rev`. */
	private readonly pendingOriginalRevs = new Map<string, string>();
	private readonly restoringOriginals = new Set<string>();
	private readonly listeners = new Set<(state: DraftFillState) => void>();
	private pendingRestore: RestoreEntry[] = [];
	private fillVersion = 0;
	private restoring = false;
	private state: DraftFillState = EMPTY_DRAFT;

	constructor() {
		this.commands = createDirectRegistry(createControlCommands(this.registry));
		this.agent = createDirectClient(this.commands, {
			actor: { kind: 'agent', id: 'todo-copilot', label: 'Copilot' },
		});
		this.person = createDirectClient(this.commands, {
			actor: { kind: 'human' },
		});
		this.registry.onChange(({ id, actor, source, value, previous, rev }) => {
			if (source === 'set' && actor?.kind === 'agent') {
				if (this.restoringOriginals.has(id)) {
					this.restoringOriginals.delete(id);
					const original = this.fillsById.get(id)?.[0];
					if (!original || sameValue(value, original.previous)) {
						this.clearControl(id);
					}
				} else {
					this.fillVersion += 1;
					const fills = this.fillsById.get(id);
					const record: FillRecord = { version: this.fillVersion, previous, rev };
					if (fills) {
						fills.push(record);
					} else {
						this.fillsById.set(id, [record]);
					}
					this.pendingOriginalRevs.delete(id);
					this.filled.add(id);
				}
			} else if (source === 'control') {
				this.clearControl(id);
			} else if (source === 'restore') {
				this.pendingRestore = this.pendingRestore.filter((entry) => entry.id !== id);
				const fills = this.fillsById.get(id);
				if (!fills || fills.length === 0) {
					this.clearControl(id);
				} else {
					const latest = fills.at(-1);
					if (latest && sameValue(value, latest.previous)) {
						fills.pop();
					}
					const original = fills[0];
					// Clear the mark only when the control is back to the person's pre-copilot value.
					// If the copilot filled the same control twice, one control-restore steps back to
					// the copilot's first value, which must keep its mark until fully restored.
					if (!original || sameValue(value, original.previous)) {
						this.clearControl(id);
					}
				}
			}
			this.publish();
		});
	}

	get current(): DraftFillState {
		return this.state;
	}

	subscribe(listener: (state: DraftFillState) => void): () => void {
		this.listeners.add(listener);
		listener(this.state);
		return () => this.listeners.delete(listener);
	}

	/** Bind the add-todo form by tag from Violet's shipped `state-contracts.json`. */
	bindForm(form: BindableContainer): () => void {
		return bindControls(this.registry, form, {
			screen: 'Add a todo',
			command: 'todo-create',
			group: 'New todo',
			stateContracts,
		});
	}

	/** Run a `control-*` command on behalf of the in-app copilot agent. */
	async execute(command: string, input: Record<string, unknown>): Promise<CommandResult<unknown>> {
		const result = await this.agent.call(command, input);
		if (command === 'control-set' && result.success) {
			const incoming = readRestoreEntries(result.undoArgs).filter(
				(entry) => this.fillsById.get(entry.id)?.at(-1)?.rev === entry.rev
			);
			if (incoming.length > 0) {
				const incomingIds = new Set(incoming.map((entry) => entry.id));
				this.pendingRestore = [
					...incoming,
					...this.pendingRestore.filter((entry) => !incomingIds.has(entry.id)),
				];
				this.publish();
			}
		} else if (command === 'control-restore' && result.success) {
			this.applyRestoreResult(result.data);
		}
		return result;
	}

	/** Put back the copilot's draft fill as the person, keeping any control the person changed since. */
	async takeBack(): Promise<CommandResult<unknown> | undefined> {
		if (
			this.restoring ||
			(this.pendingRestore.length === 0 && this.pendingOriginalRevs.size === 0)
		) {
			return undefined;
		}
		this.restoring = true;
		try {
			let result: CommandResult<unknown> | undefined;
			if (this.pendingRestore.length > 0) {
				const controls = [...this.pendingRestore];
				result = await this.person.call('control-restore', { controls });
				if (!result.success) return result;
				this.applyRestoreResult(result.data);
			}

			// If the copilot filled a control more than once, control-restore verified no person
			// edit intervened and stepped back one write; finish putting back the pre-copilot value
			// guarded by the fresh rev from control-restore. Note: `control-set` refuses human actors
			// (spec §4), so this follow-up runs through `this.agent` while `restoringOriginals`
			// prevents re-marking and `rev` keeps any concurrent person edit protected.
			const followUpValues: Array<{ id: string; value: ControlValue; rev: string }> = [];
			for (const [id, rev] of this.pendingOriginalRevs) {
				const original = this.fillsById.get(id)?.[0];
				if (original) {
					followUpValues.push({ id, value: original.previous, rev });
				}
			}
			if (followUpValues.length > 0) {
				for (const item of followUpValues) this.restoringOriginals.add(item.id);
				try {
					const followUp = await this.agent.call('control-set', { values: followUpValues });
					if (!followUp.success) return followUp;
					if (!result) result = followUp;
				} finally {
					for (const item of followUpValues) this.restoringOriginals.delete(item.id);
				}
			}
			return result;
		} finally {
			this.restoring = false;
		}
	}

	/**
	 * Monotonic version incremented on each copilot fill, so `clearMarks(version)` clears only
	 * the marks and Take back state that existed when a form was submitted.
	 */
	get markVersion(): number {
		return this.fillVersion;
	}

	/**
	 * Clear agent-fill marks and Take back state from fills at or before `throughVersion`.
	 * Controls the copilot filled afterwards keep both.
	 */
	clearMarks(throughVersion: number): void {
		const clearedIds = new Set<string>();
		const allIds = new Set([
			...this.filled,
			...this.fillsById.keys(),
			...this.pendingOriginalRevs.keys(),
			...this.pendingRestore.map((entry) => entry.id),
		]);
		for (const id of allIds) {
			const fills = this.fillsById.get(id);
			const remaining = fills?.filter((entry) => entry.version > throughVersion) ?? [];
			if (remaining.length === 0) {
				clearedIds.add(id);
				this.filled.delete(id);
				this.fillsById.delete(id);
				this.pendingOriginalRevs.delete(id);
			} else if (fills && remaining.length !== fills.length) {
				this.fillsById.set(id, remaining);
			}
		}
		if (clearedIds.size > 0) {
			this.pendingRestore = this.pendingRestore.filter((entry) => !clearedIds.has(entry.id));
		}
		this.publish();
	}

	private clearControl(id: string): void {
		this.filled.delete(id);
		this.fillsById.delete(id);
		this.pendingOriginalRevs.delete(id);
		this.pendingRestore = this.pendingRestore.filter((entry) => entry.id !== id);
	}

	private applyRestoreResult(data: unknown): void {
		const { restored, skipped } = readRestoreOutcome(data);
		const clearPendingIds = new Set<string>();
		for (const item of restored) {
			clearPendingIds.add(item.id);
			const original = this.fillsById.get(item.id)?.[0];
			if (!original || sameValue(item.value, original.previous)) {
				this.filled.delete(item.id);
				this.fillsById.delete(item.id);
				this.pendingOriginalRevs.delete(item.id);
			} else {
				this.pendingOriginalRevs.set(item.id, item.rev);
			}
		}
		for (const item of skipped) {
			if (CLEARING_SKIP_REASONS.has(item.reason)) {
				clearPendingIds.add(item.id);
				this.filled.delete(item.id);
				this.fillsById.delete(item.id);
				this.pendingOriginalRevs.delete(item.id);
			}
		}
		this.pendingRestore = this.pendingRestore.filter((entry) => !clearPendingIds.has(entry.id));
		this.publish();
	}

	private publish(): void {
		const filledIds = [...this.filled];
		const canTakeBack =
			(this.pendingRestore.length > 0 || this.pendingOriginalRevs.size > 0) && filledIds.length > 0;
		const next: DraftFillState = { filledIds, canTakeBack };
		if (
			next.canTakeBack === this.state.canTakeBack &&
			next.filledIds.length === this.state.filledIds.length &&
			next.filledIds.every((id, index) => id === this.state.filledIds[index])
		) {
			return;
		}
		this.state = next;
		for (const listener of this.listeners) listener(this.state);
	}
}

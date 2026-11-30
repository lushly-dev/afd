import { describe, expect, it, vi } from 'vitest';

vi.mock('./editor-frame.js', () => ({ LoamEditorFrame: class {} }));
vi.mock('../elements/events.js', () => ({ hearAnswers: () => {} }));
vi.mock('./editor-parts.js', () => ({ focusMain: () => {} }));

import { saveAll, stageAll } from './editor-actions.js';
import type { LoamEditorFrame } from './editor-frame.js';

function fakeFrame(overrides: {
	dirty: boolean;
	pending?: ReturnType<LoamEditorFrame['pendingSave']>;
	save?: () => Promise<void>;
}): LoamEditorFrame {
	return {
		dirty: overrides.dirty,
		pendingSave: () => overrides.pending ?? null,
		save: overrides.save ?? (async () => undefined),
	} as unknown as LoamEditorFrame;
}

describe('editor-actions pagehide staging (#3399)', () => {
	it('does not invoke onSaved when an earlier save settles while the frame is still dirty', async () => {
		let finishSave!: () => void;
		const frame = fakeFrame({
			dirty: true,
			pending: {
				document: 'doc_1',
				scope: { workspace: 'ws-1' },
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'newer draft' },
			},
			save: () =>
				new Promise<void>((resolve) => {
					finishSave = resolve;
				}),
		});
		const onSaved = vi.fn();
		saveAll([frame], onSaved);
		finishSave();
		await Promise.resolve();
		await Promise.resolve();
		// Frame stayed dirty (newer edits arrived while save was in flight), so the staged draft must stay.
		expect(onSaved).not.toHaveBeenCalled();

		// Once the frame is clean and has no pending save, onSaved clears the staged draft.
		const cleanFrame = fakeFrame({
			dirty: true,
			pending: null,
			save: async () => {
				cleanFrame.dirty = false;
			},
		});
		saveAll([cleanFrame], onSaved);
		await Promise.resolve();
		await Promise.resolve();
		expect(onSaved).toHaveBeenCalledTimes(1);
		expect(onSaved).toHaveBeenCalledWith(cleanFrame);
	});

	it('stages only dirty frames that provide a pendingSave snapshot', () => {
		const stage = vi.fn(async () => undefined);
		const store = { stage, clear: vi.fn(), drain: vi.fn() };
		const dirty = fakeFrame({
			dirty: true,
			pending: {
				document: 'doc_1',
				scope: { workspace: 'ws-1' },
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_1', text: 'draft' },
			},
		});
		const clean = fakeFrame({
			dirty: false,
			pending: {
				document: 'doc_2',
				scope: { workspace: 'ws-1' },
				instance: 'probe',
				command: 'probe-content-set',
				input: { document: 'doc_2', text: 'ignored' },
			},
		});
		expect(stageAll([dirty, clean], store, 'user-1')).toEqual(['doc_1']);
		expect(stage).toHaveBeenCalledTimes(1);
		expect(stage).toHaveBeenCalledWith([
			expect.objectContaining({ document: 'doc_1', person: 'user-1' }),
		]);
	});
});

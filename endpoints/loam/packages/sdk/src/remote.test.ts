/**
 * P7-A3's SDK half (phase 7 specification, 3.3, 3.4, 4.1, 4.5, 4.7, D201, D203, D205; step 3): `@lushly-dev/loam-sdk/remote`
 * over a scope the test gives it. A view's batches go out in order with no gap, paced to 4.5's 64 a second, and a
 * refused batch or an overlong backlog is answered by a resync that builds the same tree; handlers keep phase 1's
 * handler protocol over the app port, each call on its own port, with D205's results.
 */

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { CommandResult } from '@lushly-dev/afd-core';
import {
	RENDERER_ALLOW_LIST,
	RENDERER_LIMITS,
	WORKER_HANDLERS_MESSAGE,
	WORKER_VIEW_MESSAGE,
} from '@lushly-dev/loam-renderer';
import { describe, expect, it } from 'vitest';
import { KIT_ELEMENT_NAMES_V1, WORKER_KIT_ELEMENT_NAMES_V1 } from './index.js';
import {
	createRemote,
	REMOTE_LIMITS,
	WORKER_HANDLERS_START,
	WORKER_VIEW_START,
	type WorkerElementV1,
	type WorkerScopeV1,
} from './remote-runtime.js';

type Op = readonly unknown[];
interface Batch {
	seq: number;
	ops: Op[];
	part?: number;
	parts?: number;
}

/** A port the test reads: what the runtime posts, and a way to post to it. */
class FakePort {
	readonly sent: unknown[] = [];
	onmessage: ((event: { data: unknown }) => void) | null = null;
	postMessage(message: unknown): void {
		this.sent.push(message);
	}
	deliver(data: unknown): void {
		this.onmessage?.({ data });
	}
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function until<T>(read: () => T | undefined): Promise<T> {
	for (let tries = 0; tries < 200; tries += 1) {
		const value = read();
		if (value !== undefined) return value;
		await settle();
	}
	throw new Error('Nothing arrived.');
}

/** A worker's scope, its clock and its timers, all the test's. */
function harness() {
	let start: ((event: { data: unknown; ports: readonly MessagePort[] }) => void) | undefined;
	const console: Record<string, unknown> = {};
	const scope: WorkerScopeV1 = {
		addEventListener: (_type, listener) => {
			start = listener;
		},
		removeEventListener: () => {
			start = undefined;
		},
		console,
	};
	let clock = 0;
	const timers: Array<{ at: number; run(): void }> = [];
	const remote = createRemote(scope, {
		now: () => clock,
		setTimeout: (run, ms) => timers.push({ at: clock + ms, run }),
	});
	const tree = new FakePort();
	const app = new FakePort();
	return {
		remote,
		console,
		tree,
		app,
		get listening() {
			return start !== undefined;
		},
		post(data: unknown, ports: readonly unknown[]) {
			start?.({ data, ports: ports as readonly MessagePort[] });
		},
		startView(context: Record<string, unknown> = {}) {
			start?.({
				data: { kind: WORKER_VIEW_MESSAGE, context },
				ports: [tree, app] as unknown as MessagePort[],
			});
		},
		batches: () => tree.sent as Batch[],
		logs: () =>
			app.sent.flatMap((message) =>
				typeof message === 'object' && message !== null && 'log' in message
					? [(message as { log: { level: string; text: string } }).log]
					: []
			),
		/** Moves the clock on and runs the timers it reaches. */
		async advance(ms: number) {
			clock += ms;
			for (const timer of timers.splice(0)) {
				if (timer.at <= clock) timer.run();
				else timers.push(timer);
			}
			await settle();
		},
	};
}

/** The renderer's tree as a model: what a list of batches builds, written out as text. */
function build(batches: readonly Batch[]): string {
	interface Node {
		tag?: string;
		text?: string;
		attributes: Map<string, string>;
		properties: Map<string, unknown>;
		events: Set<string>;
		children: number[];
		parent?: number;
	}
	let nodes = new Map<number, Node>();
	const fresh = () => {
		const made = new Map<number, Node>();
		made.set(0, { attributes: new Map(), properties: new Map(), events: new Set(), children: [] });
		return made;
	};
	nodes = fresh();
	let detached: Map<number, Node> | undefined;
	const apply = (into: Map<number, Node>, op: Op) => {
		const [kind, a, b, c] = op;
		const detach = (id: number) => {
			const node = into.get(id) as Node;
			if (node.parent === undefined) return;
			const siblings = (into.get(node.parent) as Node).children;
			siblings.splice(siblings.indexOf(id), 1);
			node.parent = undefined;
		};
		const forget = (id: number) => {
			const node = into.get(id);
			into.delete(id);
			for (const child of node?.children ?? []) forget(child);
		};
		if (kind === 'c')
			into.set(a as number, {
				tag: b as string,
				attributes: new Map(),
				properties: new Map(),
				events: new Set(),
				children: [],
			});
		else if (kind === 't') {
			const existing = into.get(a as number);
			if (existing) {
				for (const child of existing.children.splice(0)) forget(child);
				existing.text = b as string;
			} else
				into.set(a as number, {
					text: b as string,
					attributes: new Map(),
					properties: new Map(),
					events: new Set(),
					children: [],
				});
		} else if (kind === 'a') {
			if (c === null) into.get(a as number)?.attributes.delete(b as string);
			else into.get(a as number)?.attributes.set(b as string, c as string);
		} else if (kind === 'p') into.get(a as number)?.properties.set(b as string, c);
		else if (kind === 'l') into.get(a as number)?.events.add(b as string);
		else if (kind === 'i') {
			detach(b as number);
			(into.get(a as number) as Node).children.push(b as number);
			(into.get(b as number) as Node).parent = a as number;
		} else if (kind === 'r') {
			detach(a as number);
			forget(a as number);
		}
	};
	for (const batch of batches) {
		if (batch.part === undefined) {
			for (const op of batch.ops) apply(nodes, op);
			continue;
		}
		if (batch.part === 1) detached = fresh();
		for (const op of batch.ops) apply(detached as Map<number, Node>, op);
		if (batch.part === batch.parts) nodes = detached as Map<number, Node>;
	}
	const write = (id: number): string => {
		const node = nodes.get(id) as Node;
		if (node.tag === undefined && id !== 0) return JSON.stringify(node.text);
		const attributes = [...node.attributes].map(
			([name, value]) => ` ${name}=${JSON.stringify(value)}`
		);
		const properties = [...node.properties].map(
			([name, value]) => ` .${name}=${JSON.stringify(value)}`
		);
		const events = [...node.events].map((type) => ` @${type}`);
		const text = node.text === undefined ? '' : JSON.stringify(node.text);
		return `<${node.tag ?? 'root'}${attributes.join('')}${properties.join('')}${events.join('')}>${text}${node.children.map(write).join('')}</>`;
	};
	return write(0);
}

describe('P7-A3: a worker view’s batches are ordered with no gap (4.1, D203)', () => {
	it('P7-A3: the first batch is seq 1 and each next is one more, a task’s operations in one batch, in the renderer’s shape', async () => {
		const t = harness();
		const { h } = t.remote;
		// Made before the frame's start: held, and sent as the first batch.
		const button = h('violet-button', { variant: 'primary', disabled: false }, 'Add');
		t.remote.connectWorkerView((root) => {
			root.append(button);
		});
		t.startView();
		await settle();
		expect(t.batches()).toEqual([
			{
				seq: 1,
				ops: [
					['c', 1, 'violet-button'],
					['a', 1, 'variant', 'primary'],
					['a', 1, 'disabled', null],
					['t', 2, 'Add'],
					['i', 1, 2, null],
					['i', 0, 1, null],
				],
			},
		]);
		button.setText('Added');
		await settle();
		button.setAttribute('disabled', true);
		await settle();
		button.removeAttribute('variant');
		await settle();
		expect(t.batches().map((batch) => batch.seq)).toEqual([1, 2, 3, 4]);
		expect(t.batches().slice(1)).toEqual([
			{ seq: 2, ops: [['t', 1, 'Added']] },
			{ seq: 3, ops: [['a', 1, 'disabled', '']] },
			{ seq: 4, ops: [['a', 1, 'variant', null]] },
		]);
		expect(build(t.batches())).toBe('<root><violet-button disabled="">"Added"</></>');
	});

	it('P7-A3: past 64 batches in a second the rest are held and joined in order, sent as the next seq when the second ends (4.5)', async () => {
		const t = harness();
		t.startView();
		const list = t.remote.h('section', null);
		t.remote.connectWorkerView((root) => {
			root.append(list);
		});
		await settle();
		for (let index = 1; index < 64; index += 1) {
			list.append(t.remote.h('p', null, `item ${index}`));
			await settle();
		}
		expect(t.batches()).toHaveLength(REMOTE_LIMITS.batchesPerSecond);
		list.append(t.remote.h('p', null, 'held 1'));
		await settle();
		list.append(t.remote.h('p', null, 'held 2'));
		await settle();
		expect(t.batches()).toHaveLength(64);
		await t.advance(999);
		expect(t.batches()).toHaveLength(64);
		await t.advance(1);
		expect(t.batches()).toHaveLength(65);
		const held = t.batches()[64] as Batch;
		expect(held.seq).toBe(65);
		expect(held.part).toBeUndefined();
		expect(held.ops.filter((op) => op[0] === 't').map((op) => op[2])).toEqual(['held 1', 'held 2']);
		expect(t.batches().map((batch) => batch.seq)).toEqual(
			Array.from({ length: 65 }, (_, index) => index + 1)
		);
	});

	it('P7-A3: a backlog over 1,000 operations is sent as a resync, in parts of at most 1,000 with consecutive seqs, that builds the same tree; the method calls waiting answer null (4.4)', async () => {
		const t = harness();
		t.startView();
		const list = t.remote.h('section', { title: 'small' });
		t.remote.connectWorkerView((root) => {
			root.append(list);
		});
		await settle();
		for (let index = 1; index < 64; index += 1) {
			list.append(t.remote.h('violet-badge', null));
			await settle();
		}
		// Held past the second: 1,500 operations, over a batch's limit.
		const replaced = t.remote.h('p', null, 'gone');
		list.append(replaced);
		const removedCall = replaced.call('checkValidity');
		for (let index = 0; index < 750; index += 1) list.append(t.remote.h('violet-badge', null));
		replaced.remove();
		const check = t.remote.h('violet-checkbox', null);
		check.setChecked(true);
		check.on('change', () => {});
		list.append(check);
		// A call on an element the resync keeps answers null too, and is never sent (the owner's decision of 2026-12-06).
		const keptCall = check.call('checkValidity');
		await settle();
		const all = [...t.batches()];
		expect(all).toHaveLength(64);
		await t.advance(1000);
		const resync = t.batches().slice(64);
		expect(resync.length).toBeGreaterThan(1);
		expect(resync.map((batch) => [batch.seq, batch.part, batch.parts])).toEqual(
			resync.map((_, index) => [65 + index, index + 1, resync.length])
		);
		for (const part of resync)
			expect(part.ops.length).toBeLessThanOrEqual(RENDERER_LIMITS.batchOperations);
		const rebuilt = build(t.batches());
		expect(rebuilt.match(/<violet-badge>/g)).toHaveLength(63 + 750);
		expect(rebuilt).not.toContain('"gone"');
		expect(rebuilt).toContain('<violet-checkbox .checked=true @change></>');
		expect(rebuilt.startsWith('<root><section title="small">')).toBe(true);
		expect(await removedCall).toBeNull();
		expect(await keptCall).toBeNull();
		expect(resync.flatMap((batch) => batch.ops).filter((op) => op[0] === 'm')).toEqual([]);
		// After the resync, batches go on from the next seq.
		list.setAttribute('title', 'large');
		await t.advance(1000);
		expect(t.batches().at(-1)).toEqual({
			seq: 65 + resync.length,
			ops: [['a', 1, 'title', 'large']],
		});
	});

	it('P7-A3: a batch the renderer refuses is answered by one resync of the whole tree, its method calls and those still waiting answer null, and an older refusal changes nothing', async () => {
		const t = harness();
		t.startView();
		const select = t.remote.h('violet-select', { open: true });
		t.remote.connectWorkerView((root) => {
			root.append(select);
		});
		await settle();
		const shown = select.call('show');
		select.setAttribute('placeholder', 'Groceries');
		await settle();
		expect(t.batches().map((batch) => batch.seq)).toEqual([1, 2]);
		// Two refusals in one task, one resync.
		t.tree.deliver(['x', 'rate', { seq: 2 }]);
		t.tree.deliver(['x', 'rate', { seq: 2 }]);
		// Made after the refusal, before the resync: it waits, so the resync answers it null and never sends it (4.4).
		const waiting = select.call('hide');
		expect(await shown).toBeNull();
		await settle();
		expect(await waiting).toBeNull();
		expect(t.batches()).toHaveLength(3);
		expect(t.batches()[2]).toEqual({
			seq: 3,
			part: 1,
			parts: 1,
			ops: [
				['c', 1, 'violet-select'],
				['a', 1, 'open', ''],
				['a', 1, 'placeholder', 'Groceries'],
				['l', 1, 'open-change'],
				['i', 0, 1, null],
			],
		});
		// Batch 1 was before the resync, which already answered it.
		t.tree.deliver(['x', 'batch', { seq: 1 }]);
		await settle();
		expect(t.batches()).toHaveLength(3);
		// A refused resync is sent again, as the next seq.
		t.tree.deliver(['x', 'limit', { seq: 3 }]);
		await settle();
		expect(t.batches().map((batch) => [batch.seq, batch.part])).toEqual([
			[1, undefined],
			[2, undefined],
			[3, 1],
			[4, 1],
		]);
		expect(t.logs().filter((line) => line.level === 'warn')).toHaveLength(4);
	});

	it('P7-A3: an operation the renderer refuses is a warning on the console, and the stream goes on', async () => {
		const t = harness();
		t.startView();
		const text = t.remote.h('p', null);
		text.setAttribute('onclick', 'x');
		await settle();
		t.tree.deliver(['x', 'attr', ['a', 1, 'onclick', 'x']]);
		await settle();
		expect(t.logs()).toEqual([
			{ level: 'warn', text: 'The renderer refused an operation (attr): ["a",1,"onclick","x"]' },
		]);
		text.setText('ok');
		await settle();
		expect(t.batches().map((batch) => batch.seq)).toEqual([1, 2]);
	});
});

describe('P7-A3: a worker view’s elements, events, methods and host context (4.3, 4.4, 4.6, 4.7)', () => {
	it('P7-A3: events reach their listeners with the payload alone, a method call answers its result, and the host context is read and followed', async () => {
		const t = harness();
		const seen: unknown[] = [];
		const contexts: unknown[] = [];
		t.remote.context.on((context) => contexts.push(context.theme));
		t.startView({ theme: 'light' });
		expect(t.remote.context.current).toEqual({ theme: 'light' });
		const field = t.remote.h('violet-text-field', null);
		const stop = field.on('input', (payload) => seen.push(payload));
		field.on('input', () => seen.push('second'));
		field.setValue('milk');
		const focused = field.call('focus');
		await settle();
		expect(t.batches()[0]?.ops).toEqual([
			['c', 1, 'violet-text-field'],
			['l', 1, 'input'],
			['p', 1, 'value', 'milk'],
			['m', 1, 1, 'focus'],
		]);
		t.tree.deliver(['e', 1, 'input', { value: 'milk' }]);
		stop();
		t.tree.deliver(['e', 1, 'input', { value: 'eggs' }]);
		expect(seen).toEqual([{ value: 'milk' }, 'second', 'second']);
		t.tree.deliver(['mr', 1, true]);
		expect(await focused).toBe(true);
		t.tree.deliver(['h', { theme: 'dark' }]);
		expect(t.remote.context.current.theme).toBe('dark');
		expect(contexts).toEqual(['light', 'dark']);
	});

	it('P7-A3: h flattens lists and skips false, null and undefined; the root takes children only; a removed element, an element in itself and a foreign object are refused', async () => {
		const t = harness();
		t.startView();
		const { h } = t.remote;
		let root: Parameters<Parameters<typeof t.remote.connectWorkerView>[0]>[0] | undefined;
		t.remote.connectWorkerView((given) => {
			root = given;
		});
		const list = h('section', null, ['a', null, ['b', false]], undefined, 3);
		await settle();
		expect(
			t
				.batches()[0]
				?.ops.filter((op) => op[0] === 't')
				.map((op) => op[2])
		).toEqual(['a', 'b', '3']);
		expect(() => root?.setAttribute('class', 'x')).toThrow(TypeError);
		const inner = h('div', null);
		list.append(inner);
		expect(() => inner.append(list)).toThrow('An element cannot be appended into itself.');
		expect(() => inner.append(inner)).toThrow(TypeError);
		expect(() => list.append({ tag: 'violet-button' } as never)).toThrow(TypeError);
		inner.remove();
		expect(() => inner.setText('x')).toThrow('cannot be used again');
		expect(() => list.append(inner)).toThrow('cannot be used again');
	});

	it('P7-A3: the view’s client calls over the app port, holding calls made before the start, and a reply with no CommandResult is VIEW_RESULT_INVALID', async () => {
		const t = harness();
		const listed = t.remote.client.call('groceries-item-list');
		t.startView();
		expect(t.app.sent).toEqual([{ id: 1, call: { name: 'groceries-item-list', input: {} } }]);
		const added = t.remote.client.call(
			'groceries-item-add',
			{ name: 'milk' },
			{ level: 'workspace' }
		);
		expect(t.app.sent[1]).toEqual({
			id: 2,
			call: { name: 'groceries-item-add', input: { name: 'milk' }, level: 'workspace' },
		});
		t.app.deliver({ id: 1, result: { success: true, data: { items: [] } } });
		t.app.deliver({ id: 2, result: 'nothing' });
		expect(await listed).toEqual({ success: true, data: { items: [] } });
		expect((await added).error?.code).toBe('VIEW_RESULT_INVALID');
		const controller = new AbortController();
		const aborted = t.remote.client.call('groceries-item-list', {}, { signal: controller.signal });
		controller.abort();
		expect((await aborted).error?.code).toBe('CALL_ABORTED');
	});

	it('P7-A3: a call aborted before the start is never sent, and one whose input does not copy fails alone while the view still starts', async () => {
		const t = harness();
		const controller = new AbortController();
		const aborted = t.remote.client.call(
			'groceries-item-add',
			{ name: 'milk' },
			{ signal: controller.signal }
		);
		const uncopied = t.remote.client.call('groceries-item-add', { name: () => 'milk' });
		const kept = t.remote.client.call('groceries-item-list');
		controller.abort();
		expect((await aborted).error?.code).toBe('CALL_ABORTED');
		let ready = false;
		t.remote.connectWorkerView(() => {
			ready = true;
		});
		const app = new MessageChannel();
		const posted: unknown[] = [];
		app.port1.addEventListener('message', (event) => posted.push(event.data));
		app.port1.start();
		t.post({ kind: WORKER_VIEW_MESSAGE, context: {} }, [t.tree, app.port2]);
		expect(ready).toBe(true);
		const failed = await uncopied;
		expect(failed.error?.code).toBe('VALIDATION_ERROR');
		expect(failed.error?.suggestion).toBeTruthy();
		await until(() => (posted.length > 0 ? posted : undefined));
		expect(posted).toEqual([{ id: 3, call: { name: 'groceries-item-list', input: {} } }]);
		app.port1.close();
		void kept;
	});

	it('P7-A3: a resync rebuilds a field as the person left it: a later value attribute over an earlier setValue, and what they typed', async () => {
		const t = harness();
		t.startView();
		const set = t.remote.h('violet-text-field', null);
		const typed = t.remote.h('violet-text-field', null);
		const box = t.remote.h('violet-checkbox', null);
		t.remote.connectWorkerView((root) => {
			root.append(set, typed, box);
		});
		// The attribute written last is what the live field shows, since a kit field reflects it.
		set.setValue('a');
		set.setAttribute('value', 'b');
		typed.on('input', () => {});
		box.on('change', () => {});
		await settle();
		t.tree.deliver(['e', 2, 'input', { value: 'milk' }]);
		t.tree.deliver(['e', 3, 'change', { checked: true, value: 'on' }]);
		t.tree.deliver(['x', 'rate', { seq: 1 }]);
		await settle();
		const resync = t.batches().at(-1) as Batch;
		expect(resync.part).toBe(1);
		const writes = (id: number) =>
			resync.ops.filter((op) => (op[0] === 'a' || op[0] === 'p') && op[1] === id);
		expect(writes(1)).toEqual([['a', 1, 'value', 'b']]);
		expect(writes(2)).toEqual([['p', 2, 'value', 'milk']]);
		expect(writes(3)).toEqual([
			['p', 3, 'value', 'on'],
			['p', 3, 'checked', true],
		]);
	});

	it('P7-A3: a dialog the person closed stays closed through a resync, and its open-change says so', async () => {
		const t = harness();
		t.startView();
		const dialog = t.remote.h('violet-dialog', { open: true });
		const heard: unknown[] = [];
		dialog.on('open-change', (payload) => heard.push(payload.open));
		t.remote.connectWorkerView((root) => {
			root.append(dialog);
		});
		await settle();
		t.tree.deliver(['e', 1, 'open-change', { open: false }]);
		t.tree.deliver(['x', 'rate', { seq: 1 }]);
		await settle();
		expect(heard).toEqual([false]);
		const resync = t.batches().at(-1) as Batch;
		expect(resync.part).toBe(1);
		expect(resync.ops.filter((op) => op[0] === 'a' && op[1] === 1)).toEqual([]);
	});

	it('P7-A3: a close refused for focus leaves the dialog open in the copy a resync builds from (4.4)', async () => {
		const t = harness();
		t.startView();
		const dialog = t.remote.h('violet-dialog', { open: true });
		t.remote.connectWorkerView((root) => {
			root.append(dialog);
		});
		await settle();
		dialog.removeAttribute('open');
		await settle();
		t.tree.deliver(['x', 'focus', ['a', 1, 'open', null]]);
		t.tree.deliver(['x', 'rate', { seq: 2 }]);
		await settle();
		const resync = t.batches().at(-1) as Batch;
		expect(resync.ops).toContainEqual(['a', 1, 'open', '']);
	});

	it('P7-A3: an open refused for focus leaves the dialog closed in the copy a resync builds from (4.4)', async () => {
		const t = harness();
		t.startView();
		const dialog = t.remote.h('violet-dialog');
		t.remote.connectWorkerView((root) => {
			root.append(dialog);
		});
		await settle();
		dialog.setAttribute('open', true);
		await settle();
		t.tree.deliver(['x', 'focus', ['a', 1, 'open', '']]);
		t.tree.deliver(['x', 'rate', { seq: 2 }]);
		await settle();
		const resync = t.batches().at(-1) as Batch;
		expect(resync.part).toBe(1);
		expect(resync.ops).not.toContainEqual(['a', 1, 'open', '']);
	});

	it('P7-A3: a second open refused for focus keeps an open dialog open through a resync, and the resync’s own refused open closes it', async () => {
		const t = harness();
		t.startView();
		const dialog = t.remote.h('violet-dialog', { open: true });
		t.remote.connectWorkerView((root) => {
			root.append(dialog);
		});
		await settle();
		dialog.setAttribute('open', true);
		await settle();
		t.tree.deliver(['x', 'focus', ['a', 1, 'open', '']]);
		t.tree.deliver(['x', 'rate', { seq: 2 }]);
		await settle();
		const kept = t.batches().at(-1) as Batch;
		expect(kept.part).toBe(1);
		expect(kept.ops).toContainEqual(['a', 1, 'open', '']);
		// The rebuilt dialog starts closed, so what was open before the resync no longer counts.
		dialog.setAttribute('open', true);
		await settle();
		t.tree.deliver(['x', 'rate', { seq: 4 }]);
		await settle();
		t.tree.deliver(['x', 'focus', ['a', 1, 'open', '']]);
		t.tree.deliver(['x', 'rate', { seq: 5 }]);
		await settle();
		const closed = t.batches().at(-1) as Batch;
		expect(closed.part).toBe(1);
		expect(closed.ops).not.toContainEqual(['a', 1, 'open', '']);
	});

	const said = (open: boolean) => ['e', 1, 'open-change', { open }];
	const refused = (value: '' | null) => ['x', 'focus', ['a', 1, 'open', value]];
	const opens = (element: WorkerElementV1) => void element.setAttribute('open', true);
	const closes = (element: WorkerElementV1) => void element.removeAttribute('open');
	// Each starts open; its steps are what the view does and what the frame answers.
	it.each<{
		name: string;
		tag?: string;
		steps: Array<unknown[] | ((element: WorkerElementV1) => void)>;
		open: boolean;
	}>([
		{ name: 'closed, then refused', steps: [closes, opens, refused('')], open: false },
		{
			name: 'a select the person closed',
			tag: 'violet-select',
			steps: [said(false), opens, refused('')],
			open: false,
		},
		{
			name: 'its close refused too',
			steps: [closes, refused(null), opens, refused('')],
			open: true,
		},
		{
			name: 'opened by show',
			steps: [
				closes,
				said(false),
				(element) => void element.call('show'),
				said(true),
				opens,
				refused(''),
			],
			open: true,
		},
		{
			name: 'closed and opened in one task',
			steps: [
				(element) => {
					closes(element);
					opens(element);
				},
				said(false),
				said(true),
				opens,
				refused(''),
			],
			open: true,
		},
		{
			name: 'three writes refused at once',
			steps: [
				(element) => {
					opens(element);
					closes(element);
					opens(element);
				},
				refused(''),
				refused(null),
				refused(''),
			],
			open: true,
		},
		{
			name: 'refused, then opened by show',
			steps: [
				closes,
				said(false),
				opens,
				refused(''),
				(element) => void element.call('show'),
				said(true),
			],
			open: true,
		},
		{
			name: 'a select closed and opened in one task',
			tag: 'violet-select',
			steps: [
				(element) => {
					closes(element);
					opens(element);
				},
				said(false),
				said(true),
			],
			open: true,
		},
		{ name: 'closed before its opening was heard', steps: [closes, said(true)], open: false },
	])(
		'P7-A3: a resync leaves an element as the frame has it (4.4): $name',
		async ({ tag, steps, open }) => {
			const t = harness();
			t.startView();
			const element = t.remote.h(tag ?? 'violet-dialog', { open: true });
			t.remote.connectWorkerView((root) => {
				root.append(element);
			});
			await settle();
			for (const step of steps) {
				if (typeof step === 'function') step(element);
				else t.tree.deliver(step);
				await settle();
			}
			t.tree.deliver(['x', 'rate', { seq: t.batches().at(-1)?.seq }]);
			await settle();
			const resync = t.batches().at(-1) as Batch;
			expect(resync.part).toBe(1);
			expect(resync.ops).toContainEqual(['l', 1, 'open-change']);
			expect(resync.ops.some((op) => op[0] === 'a' && op[2] === 'open')).toBe(open);
		}
	);

	it('P7-A3: a dialog is heard closing even when the view never listens, so a resync leaves it closed', async () => {
		const t = harness();
		t.startView();
		const dialog = t.remote.h('violet-dialog', { open: true });
		t.remote.connectWorkerView((root) => {
			root.append(dialog);
		});
		await settle();
		expect(t.batches()[0]?.ops).toContainEqual(['l', 1, 'open-change']);
		t.tree.deliver(['e', 1, 'open-change', { open: false }]);
		t.tree.deliver(['x', 'rate', { seq: 1 }]);
		await settle();
		const resync = t.batches().at(-1) as Batch;
		expect(resync.ops.filter((op) => op[0] === 'a' && op[1] === 1)).toEqual([]);
	});

	/** Triggers a resync on a separate batch, as the renderer never emits both an op refusal and a rate refusal for one seq. */
	const resyncViaNextBatch = async (
		t: ReturnType<typeof harness>,
		probe: WorkerElementV1
	): Promise<Batch> => {
		probe.setAttribute('title', String(t.batches().length));
		await settle();
		t.tree.deliver(['x', 'rate', { seq: t.batches().at(-1)?.seq }]);
		await settle();
		return t.batches().at(-1) as Batch;
	};

	it.each(['violet-dialog', 'violet-select'] as const)(
		'P7-A3: a %s attached already open and refused for focus stays out through a rebuild, and later writes update the detached element (4.4)',
		async (tag) => {
			const t = harness();
			t.startView();
			let viewRoot: WorkerElementV1 | undefined;
			t.remote.connectWorkerView((root) => {
				viewRoot = root;
			});
			const element = t.remote.h(tag, { open: true });
			const probe = t.remote.h('span', null);
			await settle();
			viewRoot?.append(element);
			await settle();
			t.tree.deliver(['x', 'focus', ['i', 0, 1, null]]);
			const resync = await resyncViaNextBatch(t, probe);
			expect(resync.part).toBe(1);
			expect(resync.ops).not.toContainEqual(['i', 0, 1, null]);
			expect(build(t.batches())).toBe('<root></>');
			// The element stays live and detached: writes reach the frame and survive another rebuild.
			element.setAttribute('aria-label', 'Confirm');
			await settle();
			expect(t.batches().at(-1)?.ops).toEqual([['a', 1, 'aria-label', 'Confirm']]);
			const afterWrite = await resyncViaNextBatch(t, probe);
			expect(afterWrite.part).toBe(1);
			expect(afterWrite.ops).toContainEqual(['a', 1, 'aria-label', 'Confirm']);
			expect(afterWrite.ops).not.toContainEqual(['i', 0, 1, null]);
			// Closing and attaching it again succeeds with the earlier write intact.
			element.removeAttribute('open');
			viewRoot?.append(element);
			await settle();
			await resyncViaNextBatch(t, probe);
			expect(build(t.batches())).toBe(`<root><${tag} aria-label="Confirm" @open-change></></>`);
		}
	);

	it('P7-A3: a container holding an open dialog refused on attach stays detached with its subtree through a rebuild (4.4)', async () => {
		const t = harness();
		t.startView();
		let viewRoot: WorkerElementV1 | undefined;
		t.remote.connectWorkerView((root) => {
			viewRoot = root;
		});
		const dialog = t.remote.h('violet-dialog', { open: true });
		const wrapper = t.remote.h('div', null, dialog);
		const probe = t.remote.h('span', null);
		await settle();
		viewRoot?.append(wrapper);
		await settle();
		t.tree.deliver(['x', 'focus', ['i', 0, 2, null]]);
		const resync = await resyncViaNextBatch(t, probe);
		expect(resync.part).toBe(1);
		expect(resync.ops).not.toContainEqual(['i', 0, 2, null]);
		expect(resync.ops).toContainEqual(['i', 2, 1, null]);
		expect(build(t.batches())).toBe('<root></>');
	});

	it('P7-A3: a refused move of an open dialog keeps it in its previous parent, or forgets it if that parent was removed (4.4)', async () => {
		const t = harness();
		t.startView();
		const first = t.remote.h('p', null, 'first');
		const dialog = t.remote.h('violet-dialog', { open: true });
		const last = t.remote.h('p', null, 'last');
		const boxA = t.remote.h('div', { 'data-part': 'a' }, first, dialog, last);
		const boxB = t.remote.h('div', { 'data-part': 'b' });
		const probe = t.remote.h('span', null);
		t.remote.connectWorkerView((root) => {
			root.append(boxA, boxB);
		});
		await settle();
		// Moving the open dialog into boxB is refused, so it stays in boxA in its original order.
		boxB.append(dialog);
		await settle();
		const moveOp = t.batches().at(-1)?.ops.at(-1);
		expect(moveOp?.[0]).toBe('i');
		t.tree.deliver(['x', 'focus', moveOp]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe(
			'<root><div data-part="a"><p>"first"</><violet-dialog open="" @open-change></><p>"last"</></><div data-part="b"></></>'
		);
		// If the move is refused after boxA was removed, the frame forgot the dialog with boxA, so the next write throws.
		boxB.append(dialog);
		boxA.remove();
		await settle();
		const secondMove = t
			.batches()
			.at(-1)
			?.ops.find((op) => op[0] === 'i');
		t.tree.deliver(['x', 'focus', secondMove]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe('<root><div data-part="b"></></>');
		expect(() => dialog.setAttribute('aria-label', 'Confirm')).toThrow('cannot be used again');
	});

	it('P7-A3: a refused move out of a parent cleared by setText forgets the element and throws on the next write (4.4)', async () => {
		const t = harness();
		t.startView();
		const select = t.remote.h('violet-select', { open: true });
		const boxA = t.remote.h('div', { 'data-part': 'a' }, select);
		const boxB = t.remote.h('div', { 'data-part': 'b' });
		const probe = t.remote.h('span', null);
		t.remote.connectWorkerView((root) => {
			root.append(boxA, boxB);
		});
		await settle();
		boxB.append(select);
		boxA.setText('replaced');
		await settle();
		const moveOp = t
			.batches()
			.at(-1)
			?.ops.find((op) => op[0] === 'i');
		t.tree.deliver(['x', 'focus', moveOp]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe(
			'<root><div data-part="a">"replaced"</><div data-part="b"></></>'
		);
		expect(() => select.setAttribute('aria-label', 'Confirm')).toThrow('cannot be used again');
	});

	it('P7-A3: two refused sibling moves restore their original order even alongside later appends (4.4)', async () => {
		const t = harness();
		t.startView();
		const first = t.remote.h('violet-select', { open: true, 'data-part': 'first' });
		const second = t.remote.h('violet-select', { open: true, 'data-part': 'second' });
		const paragraph = t.remote.h('p', null, 'stay');
		const boxA = t.remote.h('div', { 'data-part': 'a' }, first, second, paragraph);
		const boxB = t.remote.h('div', { 'data-part': 'b' });
		const probe = t.remote.h('span', null);
		t.remote.connectWorkerView((root) => {
			root.append(boxA, boxB);
		});
		await settle();
		boxB.append(first);
		boxB.append(second);
		boxA.append(t.remote.h('p', null, 'later'));
		await settle();
		const moves = (t.batches().at(-1)?.ops ?? []).filter((op) => op[0] === 'i').slice(0, 2);
		t.tree.deliver(['x', 'focus', moves[0]]);
		t.tree.deliver(['x', 'focus', moves[1]]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe(
			'<root><div data-part="a"><violet-select open="" data-part="first" @open-change></><violet-select open="" data-part="second" @open-change></><p>"stay"</><p>"later"</></><div data-part="b"></></>'
		);
	});

	it('P7-A3: more than 64 alternating refused attaches still leave a detached open select out through a rebuild (4.4)', async () => {
		const t = harness();
		t.startView();
		const boxA = t.remote.h('div', { 'data-part': 'a' });
		const boxB = t.remote.h('div', { 'data-part': 'b' });
		const select = t.remote.h('violet-select', { open: true });
		const probe = t.remote.h('span', null);
		t.remote.connectWorkerView((root) => {
			root.append(boxA, boxB);
		});
		await settle();
		for (let i = 0; i < 65; i += 1) (i % 2 === 0 ? boxA : boxB).append(select);
		await settle();
		const ops = t.batches().at(-1)?.ops ?? [];
		expect(ops).toHaveLength(65);
		for (const op of ops) t.tree.deliver(['x', 'focus', op]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe('<root><div data-part="a"></><div data-part="b"></></>');
	});

	it('P7-A3: a refused reorder within the same parent or via another parent restores the open select’s previous sibling order (4.4)', async () => {
		const t = harness();
		t.startView();
		let viewRoot: WorkerElementV1 | undefined;
		t.remote.connectWorkerView((root) => {
			viewRoot = root;
		});
		const select = t.remote.h('violet-select', null);
		const paragraph = t.remote.h('p', null, 'after');
		const boxB = t.remote.h('div', { 'data-part': 'b' });
		const probe = t.remote.h('span', null);
		viewRoot?.append(select, paragraph, boxB);
		await settle();
		select.setAttribute('open', true);
		await settle();
		// Re-appending into the same parent moves select after paragraph; refusing restores [select, paragraph, boxB].
		viewRoot?.append(select);
		await settle();
		t.tree.deliver(['x', 'focus', t.batches().at(-1)?.ops[0]]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe(
			'<root><violet-select open="" @open-change></><p>"after"</><div data-part="b"></></>'
		);
		// Moving root -> boxB -> root with no intervening resync keeps select in root before paragraph when both are refused.
		const t2 = harness();
		t2.startView();
		let root2: WorkerElementV1 | undefined;
		t2.remote.connectWorkerView((root) => {
			root2 = root;
		});
		const select2 = t2.remote.h('violet-select', { open: true });
		const paragraph2 = t2.remote.h('p', null, 'after');
		const box2 = t2.remote.h('div', { 'data-part': 'b' });
		const probe2 = t2.remote.h('span', null);
		root2?.append(select2, paragraph2, box2);
		await settle();
		box2.append(select2);
		root2?.append(select2);
		await settle();
		const ops = t2.batches().at(-1)?.ops ?? [];
		t2.tree.deliver(['x', 'focus', ops[0]]);
		t2.tree.deliver(['x', 'focus', ops[1]]);
		await resyncViaNextBatch(t2, probe2);
		expect(build(t2.batches())).toBe(
			'<root><violet-select open="" @open-change></><p>"after"</><div data-part="b"></></>'
		);
	});

	it('P7-A3: a second append keeps an open dialog attached when only one is refused, two refusals detach it, and a stale refusal after a resync changes nothing (4.4)', async () => {
		const t = harness();
		t.startView();
		let viewRoot: WorkerElementV1 | undefined;
		t.remote.connectWorkerView((root) => {
			viewRoot = root;
		});
		const boxA = t.remote.h('div', { 'data-part': 'a' });
		const boxB = t.remote.h('div', { 'data-part': 'b' });
		viewRoot?.append(boxA, boxB);
		const dialog = t.remote.h('violet-dialog', { open: true });
		const probe = t.remote.h('span', null);
		await settle();
		// Two refused moves across different parents leave the dialog detached, not in the intermediate parent.
		boxA.append(dialog);
		boxB.append(dialog);
		await settle();
		const ops = t.batches().at(-1)?.ops ?? [];
		t.tree.deliver(['x', 'focus', ops[0]]);
		t.tree.deliver(['x', 'focus', ops[1]]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe('<root><div data-part="a"></><div data-part="b"></></>');
		// Two appends to the same parent: one refusal keeps it attached, a second detaches it.
		viewRoot?.append(dialog);
		await settle();
		const attachOp = t.batches().at(-1)?.ops[0];
		viewRoot?.append(dialog);
		await settle();
		t.tree.deliver(['x', 'focus', attachOp]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe(
			'<root><div data-part="a"></><div data-part="b"></><violet-dialog open="" @open-change></></>'
		);
		// A stale refusal arriving after a resync does not detach the rebuilt dialog.
		t.tree.deliver(['x', 'focus', attachOp]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe(
			'<root><div data-part="a"></><div data-part="b"></><violet-dialog open="" @open-change></></>'
		);
		// Two refusals on a freshly detached dialog leave it detached.
		const second = t.remote.h('violet-dialog', { open: true });
		await settle();
		viewRoot?.append(second);
		viewRoot?.append(second);
		await settle();
		const secondAttach = t.batches().at(-1)?.ops[0];
		t.tree.deliver(['x', 'focus', secondAttach]);
		t.tree.deliver(['x', 'focus', secondAttach]);
		await resyncViaNextBatch(t, probe);
		expect(build(t.batches())).toBe(
			'<root><div data-part="a"></><div data-part="b"></><violet-dialog open="" @open-change></></>'
		);
	});

	it('P7-A3: the console goes to the app port as log lines, held before the start, an error by its name and message, cut at 2,000 characters', async () => {
		const t = harness();
		(t.console.info as (...args: unknown[]) => void)('Added', 'milk', { count: 1 });
		t.startView();
		(t.console.error as (...args: unknown[]) => void)(new TypeError('bad'));
		(t.console.log as (...args: unknown[]) => void)('x'.repeat(3000));
		expect(t.logs()).toEqual([
			{ level: 'info', text: 'Added milk {"count":1}' },
			{ level: 'error', text: 'TypeError: bad' },
			{ level: 'info', text: 'x'.repeat(REMOTE_LIMITS.logLength) },
		]);
	});

	it('P7-A3: the runtime acts on one start, with its ports, and no other message on the worker’s scope', async () => {
		const t = harness();
		t.post({ kind: WORKER_VIEW_MESSAGE, context: {} }, [t.tree]);
		t.post({ kind: 'loam.other' }, [t.tree, t.app]);
		t.post('loam.worker-view', [t.tree, t.app]);
		expect(t.listening).toBe(true);
		t.startView();
		expect(t.listening).toBe(false);
	});
});

/**
 * Groceries' handlers bundle as `kernel/scenarios/p7-drafts.ts` seeds it, with its one import (the SDK's remote entry)
 * left for the context to give: the SDK cannot import the kernel, so it reads the seed's text.
 */
function groceriesHandlers(): string {
	const seed = readFileSync(
		new URL('../../kernel/scenarios/p7-drafts.ts', import.meta.url),
		'utf8'
	);
	const start =
		seed.indexOf('const GROCERIES_HANDLERS = `') + 'const GROCERIES_HANDLERS = `'.length;
	const text = seed.slice(start, seed.indexOf('\n`;', start));
	return text
		.replaceAll('\\`', '`')
		.replaceAll('\\${', '${')
		.replace(/^import .*$/m, '');
}

/** The shell's side of a handler worker: the app port, and a call with its own port (phase 1, 6.3; D201). */
function handlerShell(t: ReturnType<typeof harness>) {
	const app = new MessageChannel();
	const fromWorker: Array<Record<string, unknown>> = [];
	app.port1.addEventListener('message', (event) =>
		fromWorker.push(event.data as Record<string, unknown>)
	);
	app.port1.start();
	t.post({ kind: WORKER_HANDLERS_MESSAGE }, [app.port2]);
	let nextId = 1;
	return {
		fromWorker,
		async call(
			command: string,
			input: unknown,
			options: {
				grants?: string[];
				now?: number;
				randomSeed?: number;
				answer?(
					method: string,
					params: Record<string, unknown>
				): { result?: unknown; error?: unknown };
				withoutPort?: boolean;
			} = {}
		): Promise<CommandResult> {
			const id = nextId++;
			const call = new MessageChannel();
			call.port1.addEventListener('message', (event) => {
				const message = event.data as {
					id?: number;
					method?: string;
					params?: Record<string, unknown>;
				};
				if (message.method === undefined || message.id === undefined) return;
				const reply = options.answer?.(message.method, message.params ?? {}) ?? {
					error: { code: -32601, message: 'none' },
				};
				call.port1.postMessage({ jsonrpc: '2.0', id: message.id, ...reply });
			});
			call.port1.start();
			app.port1.postMessage(
				{
					jsonrpc: '2.0',
					id,
					method: 'dev.loam/handler-call',
					params: {
						callId: `call-${id}`,
						command,
						input,
						context: {
							traceId: `trace-${id}`,
							config: {},
							grants: options.grants ?? [],
							...(options.now === undefined ? {} : { now: options.now }),
							...(options.randomSeed === undefined ? {} : { randomSeed: options.randomSeed }),
						},
					},
				},
				options.withoutPort ? [] : [call.port2]
			);
			const answer = await until(() => fromWorker.find((message) => message.id === id));
			call.port1.close();
			return answer.result as CommandResult;
		},
		close() {
			app.port1.close();
		},
	};
}

describe('P7-A3: a handler worker keeps phase 1’s handler protocol, each call on its own port (3.4, D201, D205)', () => {
	it('P7-A3: Groceries’ handlers, as p7-drafts seeds them, run with the store through the call’s port, and the worker says it is ready', async () => {
		const t = harness();
		const shell = handlerShell(t);
		// `kernel/scenarios/p7-drafts.ts`' handlers, as written: the seed's own text, run as the worker would.
		runInNewContext(groceriesHandlers(), {
			serveWorkerHandlers: t.remote.serveWorkerHandlers,
			console: t.console,
		});
		const ready = await until(() =>
			shell.fromWorker.find((message) => message.method === 'dev.loam/handlers-ready')
		);
		expect(ready.params).toEqual({ sdk: 1, commands: ['item-add', 'item-list'] });
		const store = new Map<string, unknown>();
		const requests: unknown[] = [];
		const answer = (method: string, params: Record<string, unknown>) => {
			requests.push({ method, ...params });
			if (method !== 'dev.loam/store') return { error: { code: -32601, message: method } };
			if (params.op === 'get') return { result: store.get(params.key as string) };
			if (params.op === 'put') store.set(params.key as string, params.value);
			return { result: null };
		};
		expect(await shell.call('item-add', { name: 'milk' }, { grants: ['store'], answer })).toEqual({
			success: true,
			data: { item: { name: 'milk' } },
		});
		expect(await shell.call('item-list', {}, { grants: ['store'], answer })).toEqual({
			success: true,
			data: { items: [{ name: 'milk' }] },
		});
		expect(requests).toEqual([
			{ method: 'dev.loam/store', callId: 'call-1', op: 'get', key: 'items' },
			{
				method: 'dev.loam/store',
				callId: 'call-1',
				op: 'put',
				key: 'items',
				value: [{ name: 'milk' }],
			},
			{ method: 'dev.loam/store', callId: 'call-2', op: 'get', key: 'items' },
		]);
		expect(shell.fromWorker).toContainEqual({ log: { level: 'info', text: 'Added milk' } });
		shell.close();
	});

	it('P7-A3: a throw answers HANDLER_THREW, its text on the console and not in the journaled result (phase 1’s 9.7), with no stack, whatever was thrown', async () => {
		const t = harness();
		const shell = handlerShell(t);
		t.remote.serveWorkerHandlers({
			record: () => {
				throw { message: 'the list is gone', stack: 'at secret (store.js:1:1)' };
			},
			error: () => {
				throw new TypeError('the secret is 42');
			},
		});
		for (const [command, said] of [
			['record', 'the list is gone'],
			['error', 'TypeError: the secret is 42'],
		] as const) {
			const threw = await shell.call(command, {});
			expect(threw).toEqual({
				success: false,
				error: {
					code: 'HANDLER_THREW',
					message: `The handler of \`${command}\` threw.`,
					suggestion:
						"A handler returns `failure(...)`; read the app's console, and fix the code that threw.",
				},
			});
			expect(shell.fromWorker).toContainEqual({
				log: { level: 'error', text: `The handler of \`${command}\` threw: ${said}` },
			});
		}
		expect(JSON.stringify(shell.fromWorker)).not.toContain('store.js');
		shell.close();
	});

	it('P7-A3: a thrown record whose message getter throws still answers HANDLER_THREW, not a JSON-RPC error', async () => {
		const t = harness();
		const shell = handlerShell(t);
		t.remote.serveWorkerHandlers({
			getter: () => {
				throw {
					get message(): string {
						throw new Error('no message');
					},
				};
			},
		});
		expect((await shell.call('getter', {})).error?.code).toBe('HANDLER_THREW');
		expect(shell.fromWorker).toContainEqual({
			log: { level: 'error', text: 'The handler of `getter` threw: a thrown object' },
		});
		shell.close();
	});

	it('P7-A3: a CommandResult that cannot cross the call’s port is HANDLER_RESULT_INVALID, not a JSON-RPC error', async () => {
		const t = harness();
		const shell = handlerShell(t);
		t.remote.serveWorkerHandlers({
			fn: () => ({ success: true, data: () => 1 }) as never,
		});
		const invalid = await shell.call('fn', {});
		expect(invalid.success).toBe(false);
		expect(invalid.error?.code).toBe('HANDLER_RESULT_INVALID');
		expect(invalid.error?.suggestion).toBeTruthy();
		shell.close();
	});

	it('P7-A3: a throw answers HANDLER_THREW with no stack, another value HANDLER_RESULT_INVALID, an unknown command APP_HANDLER_MISSING, and a call with no port HANDLER_NO_CALL', async () => {
		const t = harness();
		const shell = handlerShell(t);
		t.remote.serveWorkerHandlers({
			thrower: () => {
				throw new Error('the list is gone');
			},
			plain: () => 42 as never,
			halfFailure: () => ({ success: false, error: { code: 'X' } }) as never,
			'to-string': () => ({ success: true }),
		});
		const threw = await shell.call('thrower', {});
		expect(threw.error?.code).toBe('HANDLER_THREW');
		expect(threw.error?.message).toBe('The handler of `thrower` threw.');
		expect(JSON.stringify(threw)).not.toMatch(/\bat\b.*:\d+:\d+/);
		expect(threw.error?.suggestion).toBeTruthy();
		for (const command of ['plain', 'halfFailure']) {
			const invalid = await shell.call(command, {});
			expect(invalid.error?.code).toBe('HANDLER_RESULT_INVALID');
			expect(invalid.error?.suggestion).toBeTruthy();
		}
		for (const command of ['missing', 'toString', '__proto__']) {
			const missing = await shell.call(command, {});
			expect(missing.error?.code).toBe('APP_HANDLER_MISSING');
		}
		expect((await shell.call('to-string', {}, { withoutPort: true })).error?.code).toBe(
			'HANDLER_NO_CALL'
		);
		shell.close();
	});

	it('P7-A3: ctx.now() and ctx.random() are synchronous, read the call’s message and come only with their grants; the shell’s refusal passes through with its code; the store writes by `put` alone', async () => {
		const t = harness();
		const shell = handlerShell(t);
		t.remote.serveWorkerHandlers({
			when: (_input, ctx) => ({
				success: true,
				data: {
					now: ctx.now?.(),
					random: [ctx.random?.(), ctx.random?.()],
					store: ctx.store !== undefined,
					documents: ctx.documents !== undefined,
					events: ctx.events !== undefined,
				},
			}),
			full: async (_input, ctx) => {
				await ctx.store?.put('k', 'v');
				return { success: true };
			},
			// A publish the shell refuses, not caught: answered as that refusal, not `HANDLER_THREW` (13.2).
			loud: async (_input, ctx) => {
				await ctx.events?.publish('item-added', {});
				return { success: true };
			},
			documents: async (_input, ctx) => (await ctx.documents?.list({ limit: 1 })) as CommandResult,
			'store-keys': (_input, ctx) => ({
				success: true,
				data: Object.keys(ctx.store ?? {}).sort(),
			}),
		});
		const granted = await shell.call(
			'when',
			{},
			{ grants: ['clock', 'random'], now: 1234, randomSeed: 7 }
		);
		expect(granted.data).toEqual({
			now: 1234,
			random: [expect.any(Number), expect.any(Number)],
			store: false,
			documents: false,
			events: false,
		});
		const again = await shell.call(
			'when',
			{},
			{ grants: ['clock', 'random'], now: 1234, randomSeed: 7 }
		);
		expect(again.data).toEqual(granted.data);
		expect((await shell.call('when', {}, { now: 1234, randomSeed: 7 })).data).toEqual({
			now: undefined,
			random: [undefined, undefined],
			store: false,
			documents: false,
			events: false,
		});
		const quota = await shell.call(
			'full',
			{},
			{
				grants: ['store'],
				answer: () => ({
					error: {
						code: -32000,
						message: 'The store is full.',
						data: { code: 'QUOTA_EXCEEDED', suggestion: 'Delete keys first.' },
					},
				}),
			}
		);
		expect(quota.error).toEqual({
			code: 'QUOTA_EXCEEDED',
			message: 'The store is full.',
			suggestion: 'Delete keys first.',
		});
		const tools: unknown[] = [];
		const listed = await shell.call(
			'documents',
			{},
			{
				grants: ['documents'],
				answer: (method, params) => {
					tools.push({ method, ...params });
					return { result: { structuredContent: { success: true, data: { documents: [] } } } };
				},
			}
		);
		expect(listed).toEqual({ success: true, data: { documents: [] } });
		expect(tools).toEqual([
			{
				method: 'tools/call',
				name: 'document-list',
				arguments: { limit: 1 },
				_meta: { 'dev.loam/call': 'call-5' },
			},
		]);
		// The store's write is `put` alone (4.7, the owner's decision of 2026-12-06): no `set` beside it.
		expect((await shell.call('store-keys', {}, { grants: ['store'] })).data).toEqual([
			'delete',
			'get',
			'list',
			'put',
		]);
		const rate = await shell.call(
			'loud',
			{},
			{
				grants: ['events'],
				answer: () => ({
					error: {
						code: -32000,
						message: 'Too many events',
						data: { code: 'EVENT_PUBLISH_RATE', suggestion: 'Publish again after a second' },
					},
				}),
			}
		);
		expect(rate.error).toEqual({
			code: 'EVENT_PUBLISH_RATE',
			message: 'Too many events',
			suggestion: 'Publish again after a second',
		});
		shell.close();
	});

	it('P7-A3: a handler worker’s module client has no call to stand in, and answers HANDLER_NO_CALL', async () => {
		const t = harness();
		const shell = handlerShell(t);
		await settle();
		const result = await t.remote.client.call('groceries-item-list');
		expect(result.error?.code).toBe('HANDLER_NO_CALL');
		expect(result.error?.suggestion).toContain('ctx.client');
		expect(() => t.remote.serveWorkerHandlers({})).not.toThrow();
		expect(() => t.remote.serveWorkerHandlers({})).toThrow('runs once');
		shell.close();
	});
});

describe('P7-A3: the SDK’s worker kit and limits are the renderer’s (4.2, 4.5)', () => {
	it('P7-A3: WORKER_KIT_ELEMENT_NAMES_V1 is the allow-list’s Violet elements, each one the kit can load', () => {
		const allowed = Object.keys(RENDERER_ALLOW_LIST.tags)
			.filter((tag) => tag.startsWith('violet-'))
			.sort();
		expect([...WORKER_KIT_ELEMENT_NAMES_V1].sort()).toEqual(allowed);
		for (const name of WORKER_KIT_ELEMENT_NAMES_V1)
			expect(KIT_ELEMENT_NAMES_V1 as readonly string[]).toContain(name);
	});

	it('P7-A3: the runtime keeps to the renderer’s batch limits and start messages', () => {
		expect(REMOTE_LIMITS.batchOperations).toBe(RENDERER_LIMITS.batchOperations);
		expect(REMOTE_LIMITS.batchesPerSecond).toBe(RENDERER_LIMITS.batchesPerSecond);
		expect(WORKER_VIEW_START).toBe(WORKER_VIEW_MESSAGE);
		expect(WORKER_HANDLERS_START).toBe(WORKER_HANDLERS_MESSAGE);
	});

	it('P7-A3: the remote entry’s code holds no WebRTC name, network call or way to evaluate a string or import at run time', () => {
		for (const file of ['remote.ts', 'remote-runtime.ts', 'handler-call.ts', 'rpc.ts']) {
			const code = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
			for (const word of [
				'RTCPeerConnection',
				'RTCDataChannel',
				'createDataChannel',
				'eval(',
				'new Function',
				'import(',
				'importScripts',
				'fetch(',
				'XMLHttpRequest',
				'WebSocket',
			])
				expect(code.includes(word), `${file} holds ${word}`).toBe(false);
		}
	});
});

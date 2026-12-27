/**
 * @fileoverview What the project panel loads once it shows, beside its menus (documents specification, 8.1; #6078): dragging
 * (`panel-drag.ts`), and which agent works in which document, from `kernel.activity` (D255). An
 * agent works in a document while a call that names it goes on, and for a minute after, since a piece of work is many short
 * calls. Nothing in Loam says yet that a person is in a document: that comes with the collaboration service.
 */

import { css } from '@lushly-dev/fast-element';
import type { ActivityV1, LoamKernel } from '@lushly-dev/loam-kernel';
import { agentName } from '@lushly-dev/loam-kernel/owner-title';
import { goesOn } from '../agent-log/log.js';
import type { LoamDocumentsSidebar } from './documents-sidebar.js';
import { dragInto } from './panel-drag.js';
import type { LoamTree, LoamTreeNode } from './tree.js';

/** How long after its last call an agent still counts as at work. */
export const WORK_MS = 60_000;

const markStyles = css`
	.mark {
		display: inline-block;
		inline-size: var(--violet-space-inline-tight);
		block-size: var(--violet-space-inline-tight);
		margin-inline: var(--violet-space-inline-tight);
		border-radius: var(--violet-radius-round);
		background: var(--violet-color-control-selected-foreground);
	}
	@media (forced-colors: active) {
		.mark {
			background: ButtonText;
		}
	}
`;

/** What the agent is called on the row. */
function nameOf(agent: ActivityV1['agent']): string {
	if (agent.kind === 'outside') return agentName(agent.client);
	return agent.kind === 'member' || ('member' in agent && agent.member)
		? 'An agent'
		: 'The copilot';
}

interface Work {
	/** The calls that go on, and whose each is. */
	calls: Map<string, string>;
	/** Whose call ended last, for a minute. */
	last?: string | undefined;
	timer?: ReturnType<typeof setTimeout>;
}

type Heard = Pick<LoamKernel, 'activity' | 'subscribe'>;

/**
 * Who works in which document, for as long as the page and the person are the same: the panel is taken away and made again as
 * the person goes to an app, their account or all projects, and the work goes on.
 */
class AtWork {
	/** By document. */
	readonly at = new Map<string, Work>();
	/** The panels that show it. */
	readonly shown = new Set<() => void>();

	async hear(kernel: Heard): Promise<void> {
		const off = kernel.subscribe(({ personChanged, success, command }) => {
			// The next person may not know of it.
			if (!personChanged && !(success && /^auth-sign-(in|out)$/.test(command))) return;
			for (const { timer } of this.at.values()) clearTimeout(timer);
			this.at.clear();
			this.#show();
		});
		try {
			await kernel.activity?.subscribe((message) => this.#heard(message));
		} catch (cause) {
			// Another takes its place.
			off();
			throw cause;
		}
	}

	#show(): void {
		for (const show of this.shown) show();
	}

	#heard({ document, call, state, agent }: ActivityV1): void {
		if (document === undefined) return;
		const work: Work = this.at.get(document) ?? { calls: new Map() };
		const show = () => {
			if (work.calls.size > 0 || work.last) this.at.set(document, work);
			else this.at.delete(document);
			this.#show();
		};
		work.calls.delete(call);
		if (goesOn({ state })) work.calls.set(call, nameOf(agent));
		// Nothing of a refused one ran, so nobody was there for it, and who is there stays.
		else if (state !== 'refused') {
			work.last = nameOf(agent);
			clearTimeout(work.timer);
			work.timer = setTimeout(() => {
				work.last = undefined;
				show();
			}, WORK_MS);
		}
		show();
	}
}

const works = new WeakMap<object, AtWork>();

/** The one record of a page's kernel, which hears from the first panel on. */
function atWorkOf(kernel: Heard): AtWork {
	const held = works.get(kernel);
	if (held) return held;
	const work = new AtWork();
	// The next panel asks again where the kernel had not loaded what tells of it, or that failed to load.
	if (kernel.activity) {
		works.set(kernel, work);
		work.hear(kernel).catch((error) => {
			works.delete(kernel);
			reportError(error);
		});
	}
	return work;
}

export class PanelWork {
	readonly #work: AtWork | null;
	readonly #tree: LoamTree;
	readonly #undrag: () => void;
	readonly #mark = () => this.mark();

	constructor(
		{ kernel, tree }: Pick<LoamDocumentsSidebar, 'kernel' | 'tree'>,
		take: (row: string) => (folder: string | null) => void
	) {
		this.#tree = tree;
		tree.$fastController.addStyles(markStyles);
		this.#undrag = dragInto(tree, take);
		this.#work = kernel && atWorkOf(kernel);
		this.#work?.shown.add(this.#mark);
		// The rows are made again, since they can be dragged now.
		this.mark(true);
	}

	/** Show it on the row of each document, `doc:<id>`. */
	mark(again = false): void {
		let differs = again;
		const walk = (nodes: readonly LoamTreeNode[]): LoamTreeNode[] =>
			nodes.map((node) => {
				const work = this.#work?.at.get(node.id.replace(/^doc:/, ''));
				const name = work && ([...work.calls.values()].at(-1) ?? work.last);
				const mark = name && `${name} is working here`;
				const children = node.children && walk(node.children);
				if (mark !== node.mark) differs = true;
				return { ...node, mark, ...(children ? { children } : {}) };
			});
		const items = walk(this.#tree.items);
		if (differs) this.#tree.items = items;
	}

	/** The panel is taken away. */
	stop(): void {
		this.#work?.shown.delete(this.#mark);
		this.#undrag();
	}
}

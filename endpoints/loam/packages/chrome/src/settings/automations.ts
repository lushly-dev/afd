/**
 * @fileoverview `loam-automations-section` (phase 7 specification, 13.2), the settings tree's Automations entry: each of
 * the person's automations with its trigger, its action, whether it is on and why not, and its last run, with Delete;
 * and a form that makes one from what `automation-option-list` offers, its mapping constants only. Every read and write
 * is a command (`automation-list`, `automation-option-list`, `automation-create`, `automation-delete`, `run-list`); a
 * refusal is said in words beside the form, and the list is read again either way. Native controls, as Experiments'.
 */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { el, SettingsElement } from './parts.js';

interface Answer<T = unknown> {
	success: boolean;
	data?: T;
	error?: { code?: string; message?: string; suggestion?: string };
}

interface AutomationRow {
	id: string;
	title?: string;
	trigger: { app: string; event: string };
	action: { instance: string; command: string };
	enabled: boolean;
	disabledReason?: 'failing' | 'revoked';
	lastRun?: { state: string; at: number };
}
interface TriggerOption {
	instance: string;
	event: string;
	title: string;
}
interface ActionOption {
	instance: string;
	command: string;
	title: string;
	inputSchema: { properties?: Record<string, { type?: string; description?: string }> };
}
interface RunRow {
	actor: string;
	state: string;
	finishedAt?: number;
	startedAt: number;
}

const AUTOMATIONS_SECTION_ELEMENT = 'loam-automations-section';

const failed = (answer: Answer): string =>
	[answer.error?.message ?? 'That did not work', answer.error?.suggestion]
		.filter(Boolean)
		.join('. ');

const OFF_WORDS: Record<NonNullable<AutomationRow['disabledReason']>, string> = {
	failing: 'Off: last five runs failed. Delete and recreate to retry.',
	revoked: 'Off: the app version it calls was revoked.',
};

const RUN_WORDS: Record<string, string> = {
	claimed: 'running now',
	running: 'running now',
	done: 'succeeded',
	missed: 'missed events',
};

/** A constant typed as the action's schema says: a number, a true or false, or else the text as written. */
function constant(text: string, type: string | undefined): unknown {
	if (type === 'integer' || type === 'number') return Number(text);
	if (type === 'boolean') return text === 'true';
	return text;
}

export class LoamAutomationsSection extends SettingsElement {
	kernel: LoamKernel | null = null;
	scope: { workspace: string; project?: string } = { workspace: '' };
	apps: ReadonlyArray<{ instance: string; title: string }> = [];
	#reads = 0;
	#status = el('p', { class: 'status', role: 'status', 'aria-live': 'polite' });
	#body = el('div', { class: 'fields' });
	#form = el('div', { class: 'fields' });

	connectedCallback(): void {
		const root = this.shadowRoot as ShadowRoot;
		if (root.childElementCount > 0) return;
		root.append(el('div', { class: 'section' }, this.#status, this.#body, this.#form));
	}

	#call<T>(name: string, input: unknown): Promise<Answer<T>> {
		return (this.kernel?.call(name, input, { scope: this.scope }) ??
			Promise.resolve({ success: false })) as Promise<Answer<T>>;
	}

	#title = (instance: string): string =>
		this.apps.find((app) => app.instance === instance)?.title ?? instance;

	/** Read the list, the last runs and the options again and draw them; a read overtaken by a later one draws nothing. */
	async read(): Promise<void> {
		const generation = ++this.#reads;
		const [listed, runs, options] = await Promise.all([
			this.#call<{ automations: AutomationRow[] }>('automation-list', {}),
			this.#call<{ runs: RunRow[] }>('run-list', { kind: 'automation', limit: 100 }),
			this.#call<{ triggers: TriggerOption[]; actions: ActionOption[] }>(
				'automation-option-list',
				{}
			),
		]);
		if (generation !== this.#reads) return;
		if (!listed.success || !listed.data) {
			this.#body.replaceChildren(
				el('p', { class: 'error' }, `Your automations could not be read. ${failed(listed)}`)
			);
			return;
		}
		const last = new Map<string, RunRow>();
		for (const run of runs.data?.runs ?? []) if (!last.has(run.actor)) last.set(run.actor, run);
		const rows = listed.data.automations;
		this.#body.replaceChildren(
			...(rows.length === 0
				? [el('p', { class: 'note' }, 'You have no automations.')]
				: rows.map((row) => this.#row(row, last.get(`automation:${row.id}`), runs.success)))
		);
		this.#form.replaceChildren(
			...(options.success && options.data
				? this.#creator(options.data.triggers, options.data.actions)
				: [
						el(
							'p',
							{ class: 'error' },
							`What can be connected could not be read. ${failed(options)}`
						),
					])
		);
	}

	/** One automation: what starts it, what it calls, whether it is on, its last run, and Delete. */
	#row(row: AutomationRow, run: RunRow | undefined, runsOk: boolean): HTMLElement {
		const id = `automation-${row.id}`;
		const remove = el('button', { type: 'button' }, 'Delete') as HTMLButtonElement;
		remove.addEventListener('click', () => {
			void this.#delete(row);
		});
		const last =
			row.lastRun ?? (run ? { state: run.state, at: run.finishedAt ?? run.startedAt } : undefined);
		const lastLine = last
			? `Last run ${RUN_WORDS[last.state] ?? last.state}, ${new Date(last.at).toLocaleString()}.`
			: runsOk
				? 'It has not run yet.'
				: 'Last run could not be read.';
		return el(
			'section',
			{ class: 'section', id, 'aria-labelledby': `${id}-title` },
			el('h3', { id: `${id}-title` }, row.title ?? `${row.trigger.event} → ${row.action.command}`),
			el(
				'p',
				{},
				`When ${this.#title(row.trigger.app)} publishes ${row.trigger.event}, run ${row.action.command} in ${this.#title(row.action.instance)}.`
			),
			el(
				'p',
				{ class: 'note' },
				row.enabled ? 'On.' : (OFF_WORDS[row.disabledReason ?? 'failing'] ?? 'Off.')
			),
			el('p', { class: 'note' }, lastLine),
			remove
		);
	}

	/** The form: a trigger, an action, a title, and a constant for each of the action's inputs. */
	#creator(triggers: TriggerOption[], actions: ActionOption[]): HTMLElement[] {
		if (triggers.length === 0 || actions.length === 0)
			return [
				el(
					'p',
					{ class: 'note' },
					'To make an automation, one app must publish an event and another must offer an action.'
				),
			];
		const pick = (id: string, label: string, items: Array<[string, string]>) => {
			const select = el(
				'select',
				{ id },
				...items.map(([value, text]) => el('option', { value }, text))
			) as HTMLSelectElement;
			return [select, el('label', { for: id }, label, select)] as const;
		};
		const [trigger, triggerField] = pick(
			'automation-new-trigger',
			'When',
			triggers.map((each) => [each.event, `${each.title} (${this.#title(each.instance)})`])
		);
		const [action, actionField] = pick(
			'automation-new-action',
			'Run',
			actions.map((each) => [each.command, `${each.title} (${this.#title(each.instance)})`])
		);
		const title = el('input', { id: 'automation-new-title', maxlength: '80' }) as HTMLInputElement;
		const inputs = el('div', { class: 'fields' });
		const constants = new Map<string, [HTMLInputElement, string | undefined]>();
		const drawInputs = () => {
			constants.clear();
			const chosen = actions.find((each) => each.command === action.value);
			const properties = Object.entries(chosen?.inputSchema.properties ?? {});
			inputs.replaceChildren(
				...properties.map(([key, schema]) => {
					const box = el('input', { id: `automation-new-input-${key}` }) as HTMLInputElement;
					constants.set(key, [box, schema.type]);
					return el(
						'label',
						{ for: box.id },
						`${key}${schema.description ? `: ${schema.description}` : ''} (left empty, not given)`,
						box
					);
				})
			);
		};
		action.addEventListener('change', drawInputs);
		drawInputs();
		const create = el('button', { type: 'button' }, 'Create automation') as HTMLButtonElement;
		create.addEventListener('click', () => {
			const inputMapping: Record<string, { value: unknown }> = {};
			for (const [key, [box, type]] of constants)
				if (box.value !== '') inputMapping[key] = { value: constant(box.value, type) };
			void this.#create({
				...(title.value.trim() !== '' ? { title: title.value.trim() } : {}),
				trigger: { event: trigger.value },
				action: { command: action.value, inputMapping },
			});
		});
		return [
			el('h3', {}, 'New automation'),
			triggerField,
			actionField,
			el('label', { for: title.id }, 'Name (optional)', title),
			inputs,
			el(
				'p',
				{ class: 'note' },
				'Runs as you where agents act on their own, and keeps running after you close Loam.'
			),
			create,
		];
	}

	async #create(input: unknown): Promise<void> {
		const done = await this.#call('automation-create', input);
		this.#status.textContent = done.success
			? 'The automation is on.'
			: `The automation was not made. ${failed(done)}`;
		await this.read();
	}

	async #delete(row: AutomationRow): Promise<void> {
		const done = await this.#call('automation-delete', { automation: row.id });
		const name = row.title ?? row.action.command;
		this.#status.textContent = done.success
			? `${name} was deleted.`
			: `${name} was not deleted. ${failed(done)}`;
		await this.read();
	}
}

/** Defines the panel once, and answers its tag. */
export function definePanel(): string {
	if (!customElements.get(AUTOMATIONS_SECTION_ELEMENT))
		customElements.define(AUTOMATIONS_SECTION_ELEMENT, LoamAutomationsSection);
	return AUTOMATIONS_SECTION_ELEMENT;
}

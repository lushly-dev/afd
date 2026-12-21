/**
 * @fileoverview The account section's personas tab (phase 3 specification, 5.1, 6.1 to 6.3 and 14), in the `account`
 * chunk with `account.ts`, which alone imports it: the person's personas, `default` first, each with its title, how
 * others see it and whether it is the one in use, in words; "Use" switches to one (`persona-set`), "Edit" changes it
 * (`persona-update`), "Remove" removes it after a native modal dialog says what follows (`persona-remove`); and a form
 * makes a new one (`persona-create`). The form holds every field 6.1 gives a persona: its title, the name, pronouns
 * and avatar others see, its defaults and what it shows first. Every change is a command. A persona is the person's
 * own lens: it changes what is shown first and how they look, never what anyone may do (6.2), and the tab says so.
 */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import { ownerTitle } from '@lushly-dev/loam-kernel/owner-title';
import { type Answer, button, confirmIn, el } from './account-parts.js';

/** A persona as `persona-list` returns it (6.1), the fields this tab shows and edits. */
interface PersonaRow {
	id: string;
	title: string;
	presentation: { name?: string; pronouns?: string; avatar?: string };
	defaults?: {
		landing?: { section?: string; app?: string };
		project?: string | null;
		density?: string;
		theme?: string;
	};
	emphasis?: { apps?: string[]; sections?: string[] };
}

/** What the form offers beside the literals below: the workspace's app instances and its projects. */
interface Choices {
	apps: Array<{ instance: string; title: string }>;
	projects: Array<{ slug: string; name: string }>;
}

/** What the section gives this part. */
export interface PersonasView {
	kernel: LoamKernel;
	root: ShadowRoot;
	say(text: string): void;
	failed(answer: Answer): string;
	read(): Promise<void>;
}

/** 6.1's limit, `PERSONA_LIMIT` past it; the kernel decides, this only says so in place of the form. */
const PERSONA_LIMIT = 8;

/** 6.1's `EMPHASIS_APPS_MAX`: more is refused here, in words, before any command. */
const EMPHASIS_APPS_MAX = 12;

/**
 * `ICONS_V1`'s ids after `system/`, the appearance's themes and densities and 6.1's sections, as literals with their
 * names: imported, the kernel's and the manifest's modules would be parted into a chunk shared with this one (13).
 * The Chromium suite holds the form's options equal to them.
 */
const AVATARS =
	'attach calendar checkmark clock document folder image layout music search shapes type video warning'.split(
		' '
	);
const THEMES: Record<string, string> = {
	system: 'System',
	light: 'Light',
	dark: 'Dark',
	'high-contrast': 'High contrast',
	'high-contrast-dark': 'High contrast dark',
};
const DENSITIES: Record<string, string> = { comfortable: 'Comfortable', compact: 'Compact' };
const SECTIONS: Record<string, string> = {
	projects: 'Projects',
	documents: 'Documents',
	account: 'Account',
	settings: 'Settings',
	inbox: 'Inbox',
};

/** The project select's value for `project: null`, the workspace with no project: no slug is `-`, since `PROJECT_SLUG` starts and ends one with a letter or digit. */
const NO_PROJECT = '-';

/** An avatar's name, from its icon id: `system/calendar` is "Calendar". */
const avatarName = (icon: string): string => {
	const name = icon.slice(icon.indexOf('/') + 1);
	return name.charAt(0).toUpperCase() + name.slice(1);
};

/** How other members see a persona (6.1): its presentation's name, pronouns and avatar, or the person's own name. */
function shownAs(persona: PersonaRow): string {
	const { name, pronouns, avatar } = persona.presentation;
	const parts = [name ?? 'Your own name'];
	if (pronouns) parts.push(`(${pronouns})`);
	if (avatar) parts.push(`with the ${avatarName(avatar)} avatar`);
	return parts.join(' ');
}

type Option = [value: string, text: string];

/** A held app or project the lists no longer offer, named by its id. */
const gone = (id: string): string => `${id} (not in this workspace)`;

/** The same value, whatever the order of an object's keys; an array's order counts (6.2's emphasis order). */
const same = (one: unknown, other: unknown): boolean => {
	const stable = (value: unknown) =>
		JSON.stringify(value, (_key, each) =>
			each && typeof each === 'object' && !Array.isArray(each)
				? Object.fromEntries(Object.entries(each).sort(([a], [b]) => (a < b ? -1 : 1)))
				: each
		);
	return stable(one) === stable(other);
};

/** A select of `options`, set to `value`. */
function choose(id: string, text: string, options: Option[], value: string) {
	const select = el('select', { id }) as HTMLSelectElement;
	// A held value the lists no longer offer (an app or project gone) is kept as an option of its own, never lost.
	const all = options.some(([key]) => key === value)
		? options
		: [...options, [value, gone(value.slice(value.indexOf(':') + 1))] as Option];
	for (const [key, name] of all) select.append(el('option', { value: key }, name));
	select.value = value;
	return { select, label: el('label', { for: id }, text, select) };
}

/** A fieldset of checkboxes, one per option, those `held` names checked. */
function checks(id: string, legend: string, options: Option[], held: string[]) {
	// A held entry the list no longer offers is kept as a box of its own, checked, so a save never drops it unseen.
	const all = [
		...options,
		...held
			.filter((key) => !options.some(([each]) => each === key))
			.map((key): Option => [key, gone(key)]),
	];
	const boxes = all.map(([key], index) => {
		const box = el('input', {
			type: 'checkbox',
			id: `${id}-${index}`,
			value: key,
		}) as HTMLInputElement;
		box.checked = held.includes(key);
		return box;
	});
	const labels = boxes.map((box, index) =>
		el('label', { class: 'check', for: box.id }, box, (all[index] as Option)[1])
	);
	return { boxes, set: el('fieldset', {}, el('legend', {}, legend), ...labels) };
}

/** The checked boxes' values: those `held` names first, in its order (the shell's order, 6.2), then the rest. */
function checked(boxes: HTMLInputElement[], held: string[]): string[] {
	const on = boxes.filter((box) => box.checked).map((box) => box.value);
	return [...held.filter((key) => on.includes(key)), ...on.filter((key) => !held.includes(key))];
}

/** What a persona's form gives `persona-create` and `persona-update`, each object holding only what was chosen. */
interface Fields {
	title: string;
	presentation: PersonaRow['presentation'];
	defaults: NonNullable<PersonaRow['defaults']>;
	emphasis: NonNullable<PersonaRow['emphasis']>;
}

/**
 * A persona's form, for a new one or to edit `persona`: its title, the name, pronouns and avatar others see, its
 * defaults (where it starts at sign-in and in which project, its density and theme) and what it shows first (6.1,
 * 6.2). Its submit button is disabled while the command runs, so a second press makes no second persona; a title of
 * spaces alone, or more apps shown first than 6.1 allows, is refused here, in words. `cancel`, when given, adds a
 * Cancel button.
 */
function personaForm(
	view: PersonasView,
	choices: Choices,
	id: string,
	label: string,
	submit: string,
	persona: PersonaRow | undefined,
	run: (fields: Fields) => Promise<void>,
	cancel?: () => void
): HTMLFormElement {
	const field = (name: string, text: string, max: string, value = '', required = false) => {
		const input = el('input', {
			id: `${id}-${name}`,
			name,
			autocomplete: 'off',
			maxlength: max,
			...(required ? { required: '' } : {}),
		}) as HTMLInputElement;
		input.value = value;
		return { input, label: el('label', { for: `${id}-${name}` }, text, input) };
	};
	const held = persona?.defaults ?? {};
	const first = persona?.emphasis ?? {};
	const title = field('title', 'Title', '40', persona?.title, true);
	const name = field('name', 'Name others see (optional)', '80', persona?.presentation.name);
	const pronouns = field('pronouns', 'Pronouns (optional)', '40', persona?.presentation.pronouns);
	const avatar = choose(
		`${id}-avatar`,
		'Avatar others see',
		[['', 'None'], ...AVATARS.map((each): Option => [`system/${each}`, avatarName(each)])],
		persona?.presentation.avatar ?? ''
	);
	const none: Option = ['', 'No default'];
	const landing = choose(
		`${id}-landing`,
		'Start in',
		[
			none,
			['section:projects', 'Projects'],
			['section:documents', 'Documents'],
			...choices.apps.map(
				(app): Option => [`app:${app.instance}`, ownerTitle(choices.apps, app.instance)]
			),
		],
		held.landing?.section
			? `section:${held.landing.section}`
			: held.landing?.app
				? `app:${held.landing.app}`
				: ''
	);
	const project = choose(
		`${id}-project`,
		'Project',
		[
			none,
			[NO_PROJECT, 'No project: the workspace'],
			...choices.projects.map((each): Option => [each.slug, each.name]),
		],
		held.project === null ? NO_PROJECT : (held.project ?? '')
	);
	const density = choose(
		`${id}-density`,
		'Density',
		[none, ...Object.entries(DENSITIES)],
		held.density ?? ''
	);
	const theme = choose(`${id}-theme`, 'Theme', [none, ...Object.entries(THEMES)], held.theme ?? '');
	const sections = checks(
		`${id}-sections`,
		'Sections shown first',
		Object.entries(SECTIONS),
		first.sections ?? []
	);
	const apps = checks(
		`${id}-apps`,
		`Apps shown first, up to ${EMPHASIS_APPS_MAX}`,
		choices.apps.map((app): Option => [app.instance, ownerTitle(choices.apps, app.instance)]),
		first.apps ?? []
	);
	const send = el(
		'button',
		{ type: 'submit', class: 'action primary' },
		submit
	) as HTMLButtonElement;
	const controls: Node[] = [send];
	if (cancel) controls.push(button('Cancel', cancel));
	const form = el(
		'form',
		{ 'aria-label': label, class: 'persona' },
		// The fields in one row, bottom-aligned when a label wraps, the groups in even columns below, each wrapping as main
		// narrows.
		el('div', { class: 'columns fields' }, title.label, name.label, pronouns.label, avatar.label),
		el(
			'div',
			{ class: 'columns' },
			el('fieldset', {}, el('legend', {}, 'At sign-in'), landing.label, project.label),
			el('fieldset', {}, el('legend', {}, 'When you switch to it'), density.label, theme.label),
			sections.set,
			apps.set
		),
		el('div', { class: 'row' }, ...controls)
	) as HTMLFormElement;
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		if (send.disabled) return;
		const fields: Fields = {
			title: title.input.value.trim(),
			presentation: {},
			defaults: {},
			emphasis: {},
		};
		if (!fields.title) {
			view.say('Give the persona a title.');
			title.input.focus();
			return;
		}
		const appsOn = checked(apps.boxes, first.apps ?? []);
		if (appsOn.length > EMPHASIS_APPS_MAX) {
			view.say(`Choose up to ${EMPHASIS_APPS_MAX} apps to show first.`);
			apps.boxes[0]?.focus();
			return;
		}
		const sectionsOn = checked(sections.boxes, first.sections ?? []);
		const { presentation, defaults, emphasis } = fields;
		if (name.input.value.trim()) presentation.name = name.input.value.trim();
		if (pronouns.input.value.trim()) presentation.pronouns = pronouns.input.value.trim();
		if (avatar.select.value) presentation.avatar = avatar.select.value;
		const start = landing.select.value;
		const at = start.indexOf(':');
		if (at > 0) defaults.landing = { [start.slice(0, at)]: start.slice(at + 1) };
		const where = project.select.value;
		if (where) defaults.project = where === NO_PROJECT ? null : where;
		if (density.select.value) defaults.density = density.select.value;
		if (theme.select.value) defaults.theme = theme.select.value;
		if (sectionsOn.length > 0) emphasis.sections = sectionsOn;
		if (appsOn.length > 0) emphasis.apps = appsOn;
		send.disabled = true;
		try {
			await run(fields);
		} finally {
			send.disabled = false;
		}
	});
	return form;
}

/** Focus a persona's row heading after the table is built again, or the table's caption when the row is gone. */
function focusRow(root: ShadowRoot, persona: string | undefined): void {
	const row =
		persona === undefined
			? null
			: [...root.querySelectorAll<HTMLElement>('th[data-persona]')].find(
					(heading) => heading.dataset.persona === persona
				);
	(row ?? root.querySelector<HTMLElement>('#personas-caption'))?.focus();
}

/** The personas tab: the table, `default` first, then the form for a new one. */
export async function personasPart(view: PersonasView): Promise<Node[]> {
	const { kernel, root } = view;
	const [read, appList, projectList] = (await Promise.all([
		kernel.call('persona-list'),
		kernel.call('app-list'),
		kernel.call('project-list'),
	])) as [
		Answer<{ personas: PersonaRow[]; active: string }>,
		Answer<{ apps: Choices['apps'] }>,
		Answer<{ projects: Choices['projects'] }>,
	];
	if (!read.success || !read.data) return [el('p', {}, view.failed(read))];
	// The form still works without the lists: a held app or project is then kept as its own option.
	const choices: Choices = {
		apps: appList.data?.apps ?? [],
		projects: projectList.data?.projects ?? [],
	};
	const { personas, active } = read.data;
	const own = personas.filter((persona) => persona.id !== 'default');
	/** Read the tab again, then put focus back where the change was, since the rebuild removes what held it. */
	const after = async (persona: string | undefined) => {
		await view.read();
		focusRow(root, persona);
	};
	const nodes: Node[] = [
		el(
			'p',
			{},
			'A persona changes what Loam shows you first, your density and theme, and how others see your name. It never changes what you or your agents may do.'
		),
	];
	// The editor of one persona shows below the table while it is open, one at a time. A change heard from elsewhere,
	// such as the account menu's switch, reads the tab again and closes it.
	const editor = el('div', { class: 'editor' });
	const rows = personas.map((persona) => {
		const isDefault = persona.id === 'default';
		const title = isDefault ? 'Default' : persona.title;
		const actions: Node[] = [];
		if (persona.id !== active)
			actions.push(
				button(`Use ${title}`, async () => {
					const answer = (await kernel.call('persona-set', { persona: persona.id })) as Answer;
					// The shell announces the switch ("Persona: <title>"); the status says only a failure.
					view.say(answer.success ? '' : view.failed(answer));
					if (answer.success) await after(persona.id);
				})
			);
		if (!isDefault) {
			const edit = button(`Edit ${title}`, () => {
				editor.replaceChildren(
					personaForm(
						view,
						choices,
						'persona-edit',
						`Edit ${title}`,
						'Save persona',
						persona,
						async (fields) => {
							// A changed field is sent whole, so what the form cleared is cleared (6.3: each replaces the one
							// held). One left as held is not sent, so an emphasized app no longer in the workspace, which the
							// kernel refuses, never stops an edit of anything else.
							const answer = (await kernel.call('persona-update', {
								persona: persona.id,
								...Object.fromEntries(
									Object.entries(fields).filter(
										([key, value]) =>
											!same(value, persona[key as keyof PersonaRow] ?? (key === 'title' ? '' : {}))
									)
								),
							})) as Answer;
							view.say(answer.success ? `${fields.title} is saved.` : view.failed(answer));
							if (answer.success) await after(persona.id);
						},
						() => {
							editor.replaceChildren();
							edit.focus();
						}
					)
				);
				editor.querySelector<HTMLInputElement>('input')?.focus();
			});
			actions.push(
				edit,
				button(`Remove ${title}`, async () => {
					const sure = await confirmIn(
						root,
						`Remove ${title}?`,
						persona.id === active
							? `${title} is removed, and you go back to Default. Your density and theme stay as they are.`
							: `${title} is removed. You can make it again later.`,
						'Remove persona'
					);
					if (!sure) return;
					const answer = (await kernel.call('persona-remove', { persona: persona.id })) as Answer;
					view.say(answer.success ? `${title} is removed.` : view.failed(answer));
					if (answer.success) await after(undefined);
				})
			);
		}
		return el(
			'tr',
			{},
			el('th', { scope: 'row', tabindex: '-1', 'data-persona': persona.id }, title),
			el('td', {}, isDefault ? 'Your own name' : shownAs(persona)),
			// The one in use in words, never by a mark or color alone (14).
			el('td', {}, persona.id === active ? 'In use' : ''),
			el('td', {}, el('div', { class: 'row' }, ...actions))
		);
	});
	nodes.push(
		el(
			'table',
			{},
			el('caption', { id: 'personas-caption', tabindex: '-1' }, 'Your personas'),
			el(
				'thead',
				{},
				el(
					'tr',
					{},
					...['Title', 'Others see', 'State', 'Actions'].map((text) =>
						el('th', { scope: 'col' }, text)
					)
				)
			),
			el('tbody', {}, ...rows)
		),
		editor
	);
	if (own.length >= PERSONA_LIMIT) {
		nodes.push(
			el(
				'p',
				{},
				`You have ${PERSONA_LIMIT} personas, the most there can be. Remove one to make another.`
			)
		);
		return nodes;
	}
	nodes.push(
		personaForm(
			view,
			choices,
			'persona-new',
			'Make a persona',
			'Make persona',
			undefined,
			async (fields) => {
				// Only what was chosen is sent: an empty object is left out, as 6.3's input allows.
				const answer = (await kernel.call('persona-create', {
					title: fields.title,
					...Object.fromEntries(
						Object.entries(fields).filter(
							([key, value]) => key !== 'title' && Object.keys(value).length > 0
						)
					),
				})) as Answer<{ id: string }>;
				view.say(answer.success ? `${fields.title} is made.` : view.failed(answer));
				if (answer.success) await after(answer.data?.id);
			}
		)
	);
	return nodes;
}

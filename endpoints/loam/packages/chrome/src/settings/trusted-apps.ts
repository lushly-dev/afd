/**
 * @fileoverview The Autonomy section's trusted apps (#5633): a switch for each connected app, first in the section since
 * it decides more than any rule below it. An owner's switch is `workspace-app-set`, which every agent is refused.
 * Loaded with the section's first read, as `autonomy-health.ts` is, so the settings chunk does not hold it.
 */

import type { LoamKernel } from '@lushly-dev/loam-kernel';
import type { el as makeEl } from './parts.js';

/** A `workspace-app` record, as far as this list reads it. */
export interface TrustRecordV1 {
	id: string;
	/** Set for a connected app alone: any other runs inside Loam, with nothing to trust. */
	transport?: string;
	trusted?: boolean;
	overrides: { enabled?: boolean; trusted?: boolean };
	listed: string | null;
}

export interface TrustRowV1 {
	instance: string;
	title: string;
	on: boolean;
	/** The deployment reviewed it, whatever an owner said since. */
	reviewed: boolean;
}

export const TRUST_NOTE =
	'Agents can use the commands a trusted app lists, unless this deployment keeps one closed. They read, make and edit without asking, even when it costs money. They ask you before they delete anything or send it out, and when the app does not say what a command changes. The rules below can ask more often, or let one command send without asking. In other connected apps agents can mostly only read, and they usually ask first.';

/** The connected apps in use, by title. */
export const trustRows = (
	records: readonly TrustRecordV1[],
	titleOf: (instance: string) => string
): TrustRowV1[] =>
	records
		.filter(
			({ transport, listed, overrides }) =>
				transport !== undefined && listed !== null && overrides.enabled !== false
		)
		.map(({ id, trusted, overrides }) => ({
			instance: id,
			title: titleOf(id),
			on: (overrides.trusted ?? trusted) === true,
			reviewed: trusted === true,
		}))
		.sort((a, b) => a.title.localeCompare(b.title));

/** What a press writes: the deployment's own word is kept by clearing the owner's, so a later review still counts. */
export const trustInput = (
	row: TrustRowV1,
	on: boolean
): { instance: string; trusted: boolean | null } => ({
	instance: row.instance,
	trusted: on === row.reviewed ? null : on,
});

/** How a press went, in words. */
export const trustWords = (row: TrustRowV1, on: boolean): string =>
	on
		? `${row.title} is trusted. Agents can use the commands it lists, unless this deployment keeps one closed.`
		: `${row.title} is not trusted. Agents can mostly only read in it, and they usually ask first.`;

/**
 * An app that is no longer trusted gets none of the person's keys either, until they choose one for it (app keys amendment, 6).
 * The host that keeps them does not hear of an owner's word, so it is told here, also for an app with no key yet: it would
 * give a reviewed one the first key that fits. Answers what to say of it, if anything.
 */
export async function takeKey(
	modelKeys: LoamKernel['modelKeys'],
	instance: string
): Promise<string> {
	if (!modelKeys) return '';
	try {
		const { success, error } = await (await modelKeys()).choose(instance, null);
		if (success) return ' It uses none of your keys.';
		// It asks for none.
		if (error?.code === 'REQUEST_NOT_ALLOWED') return '';
	} catch {}
	return ' It may still use one of your keys: look in Keys.';
}

type Answer = { success: boolean; data?: unknown };
type Call = (name: string, input: unknown) => Promise<Answer>;

/** What the section gives to draw the list: `parts.ts`'s `el` too, so a unit test needs no DOM to read this file. */
export interface TrustSectionV1 {
	titleOf(instance: string): string;
	writable: boolean;
	/** Why it is not the caller's to change, drawn after the list. */
	note: readonly HTMLElement[];
	/** A failed answer in words. */
	failed(answer: Answer): string;
	/** Where to say how a press went. */
	status: HTMLElement;
	/** Reads the section again and draws it. */
	read(): Promise<void>;
	/** Where the section draws, to find a switch drawn anew. */
	root: ShadowRoot | null;
	el: typeof makeEl;
	/** The person's own keys, where the host keeps them. */
	modelKeys: LoamKernel['modelKeys'];
}

/** Read the workspace's apps with `call`, for the section to draw: undefined when they could not be read. */
export async function readTrust(
	call: Call
): Promise<((section: TrustSectionV1) => HTMLElement[]) | undefined> {
	const read = await call('workspace-app-list', {});
	if (!read.success || !read.data) return undefined;
	const { apps } = read.data as { apps: TrustRecordV1[] };
	return (section) => trustedApps(apps, call, section);
}

/** The list, or nothing where no app is connected. */
function trustedApps(
	records: readonly TrustRecordV1[],
	call: Call,
	section: TrustSectionV1
): HTMLElement[] {
	const { el, root } = section;
	const rows = trustRows(records, section.titleOf);
	if (rows.length === 0) return [];
	/** Write it, say how it went, and read again either way; the switch drawn anew keeps the focus. */
	const press = async (row: TrustRowV1, id: string, on: boolean): Promise<void> => {
		const done = await call('workspace-app-set', trustInput(row, on));
		section.status.textContent = done.success
			? `${trustWords(row, on)}${on ? '' : await takeKey(section.modelKeys, row.instance)}`
			: `${row.title} was not changed. ${section.failed(done)}`;
		const focused = root?.activeElement?.id === id;
		await section.read();
		if (focused) root?.getElementById(id)?.focus();
	};
	const list = rows.map((row) => {
		const id = `trust-${row.instance}`;
		const box = el('input', {
			type: 'checkbox',
			id,
			...(row.reviewed ? { 'aria-describedby': `${id}-from` } : {}),
		}) as HTMLInputElement;
		box.checked = row.on;
		box.disabled = !section.writable;
		box.addEventListener('change', () => void press(row, id, box.checked));
		return el(
			'li',
			{ class: 'row' },
			el('label', { for: id, class: 'check' }, box, row.title),
			...(row.reviewed
				? [el('span', { class: 'from', id: `${id}-from` }, 'Reviewed in this deployment')]
				: [])
		);
	});
	return [
		el(
			'section',
			{ class: 'section', 'aria-label': 'Trusted apps', id: 'trusted-apps' },
			el('h3', {}, 'Trusted apps'),
			el('p', { class: 'note' }, TRUST_NOTE),
			el('ul', { class: 'list', 'aria-label': 'Apps agents can use' }, ...list),
			...section.note
		),
	];
}

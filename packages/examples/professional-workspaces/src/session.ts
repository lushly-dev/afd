import { ControlRegistry } from '@lushly-dev/afd-view-state/controls';
import { createControlCommands } from '@lushly-dev/afd-view-state/controls/commands';

export const properties = {
	opacity: {
		label: 'Opacity',
		unit: '%',
		min: 0,
		max: 100,
		step: 1,
		initial: 68,
		sample: 62,
		format: (value: number) => `${value}%`,
	},
	gain: {
		label: 'Gain',
		unit: 'dB',
		min: -24,
		max: 6,
		step: 0.5,
		initial: -6,
		sample: -3.5,
		format: (value: number) => `${value.toFixed(1)} dB`,
	},
} as const;

export type PropertyId = keyof typeof properties;
export type Property = (typeof properties)[PropertyId];

// Both ranges align with zero and use exact binary steps. Subtracting a negative
// minimum first would round very small off-step gains onto the grid.
export function accepts(property: Property, value: number): boolean {
	return value >= property.min && value <= property.max && Number.isInteger(value / property.step);
}

export type Outcome = 'Preview' | 'Accepted' | 'Rejected' | 'Undo';
export interface Entry {
	outcome: Outcome;
	value: number;
}

/** A tiny stand-in for the app. It owns the value, history and decision to accept an edit. */
export function createSession(id: PropertyId, render: () => void) {
	const property = properties[id];
	const registry = new ControlRegistry();
	const history: number[] = [];
	const recent: Entry[] = [];
	const counts = { previews: 0, requests: 0, accepted: 0 };
	let value: number = property.initial;
	let drafting = false;
	let rejectNext = false;

	function log(outcome: Outcome, next: number) {
		recent.unshift({ outcome, value: next });
		recent.length = Math.min(recent.length, 4);
	}

	function request(next: number) {
		// Count at the boundary, even if the caller accidentally submits twice.
		counts.requests++;
		drafting = false;
		if (rejectNext || !accepts(property, next)) {
			rejectNext = false;
			log('Rejected', next);
			render();
			return false;
		}
		if (next !== value) {
			history.push(value);
			value = next;
			counts.accepted++;
			log('Accepted', next);
		}
		render();
		return true;
	}

	// One writable value for the pair. Do not let a fill displace a person's unfinished edit.
	registry.register(id, {
		read: () => ({
			kind: 'number',
			label: `${property.label} (${property.unit})`,
			min: property.min,
			max: property.max,
			description: drafting
				? 'A person is editing this value. Wait for them to finish, then run control-list again.'
				: `Steps of ${property.step} ${property.unit}`,
			readOnly: drafting,
			value,
		}),
		write: (next) => {
			if (typeof next !== 'number' || !accepts(property, next)) {
				throw new Error(`Use a number in steps of ${property.step}.`);
			}
			if (!request(next)) throw new Error('The example declined this edit.');
		},
	});

	function setDraft(active: boolean) {
		if (active === drafting) return;
		drafting = active;
		registry.notify(id);
	}

	return {
		property,
		counts,
		recent,
		commands: createControlCommands(registry),
		get value() {
			return value;
		},
		get undoCount() {
			return history.length;
		},
		get rejectNext() {
			return rejectNext;
		},
		set rejectNext(active: boolean) {
			rejectNext = active;
		},
		setDraft,
		preview(next: number) {
			counts.previews++;
			log('Preview', next);
		},
		edit(next: number) {
			request(next);
			registry.notify(id);
		},
		undo() {
			const previous = history.pop();
			if (previous === undefined) return;
			value = previous;
			drafting = false;
			log('Undo', value);
			registry.notify(id);
			render();
		},
		reset() {
			value = property.initial;
			drafting = rejectNext = false;
			counts.previews = counts.requests = counts.accepted = 0;
			recent.length = history.length = 0;
			registry.notify(id);
			render();
		},
	};
}

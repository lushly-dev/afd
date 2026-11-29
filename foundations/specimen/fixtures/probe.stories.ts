import type { MountHandle, SpecimenDefinition } from '../src/types.js';

class ProbeButton extends HTMLElement {
	constructor() {
		super();
		const root = this.attachShadow({ mode: 'open' });
		root.innerHTML = '<button type="button">Save</button>';
		const sheet = new CSSStyleSheet();
		sheet.replaceSync('button { padding: 8px; color: black; background: white; }');
		root.adoptedStyleSheets = [sheet];
	}

	setPadding(value: number): void {
		this.shadowRoot?.adoptedStyleSheets[0]?.replaceSync(
			`button { padding: ${value}px; color: black; background: white; }`
		);
	}
}
customElements.define('specimen-probe', ProbeButton);

class ClosedProbe extends HTMLElement {
	constructor() {
		super();
		this.attachShadow({ mode: 'closed' }).innerHTML = '<button>Hidden internals</button>';
	}
}
customElements.define('specimen-closed-probe', ClosedProbe);

export default { component: 'specimen-probe' };

function paddedButton(padding: number): HTMLElement {
	const element = document.createElement('specimen-probe') as ProbeButton;
	element.setPadding(padding);
	return element;
}

export const Baseline = { render: () => paddedButton(8) } satisfies SpecimenDefinition;
export const Padded = { render: () => paddedButton(40) } satisfies SpecimenDefinition;

function checkbox(checked: boolean): HTMLElement {
	const element = document.createElement('input');
	element.type = 'checkbox';
	element.setAttribute('aria-label', 'Enabled');
	element.checked = checked;
	return element;
}

export const Unchecked = { render: () => checkbox(false) } satisfies SpecimenDefinition;
export const Checked = { render: () => checkbox(true) } satisfies SpecimenDefinition;
export const Activated = {
	render: () => checkbox(false),
	targets: { control: { selector: 'input' } },
	scenario: [{ action: { click: 'control' } }, { capture: 'checked' }],
} satisfies SpecimenDefinition;

export const FrameUpdated = {
	render: () => {
		const container = document.createElement('div');
		const button = document.createElement('button');
		button.textContent = 'Schedule update';
		button.setAttribute('aria-pressed', 'false');
		button.addEventListener('click', () => {
			requestAnimationFrame(() => button.setAttribute('aria-pressed', 'true'));
		});
		const input = document.createElement('input');
		input.name = 'account';
		input.setAttribute('aria-label', 'Account');
		input.addEventListener('input', () => {
			container.dataset.clickedBeforeInput = button.getAttribute('aria-pressed') ?? '';
			requestAnimationFrame(() => {
				container.dataset.submitted = input.value;
			});
		});
		container.append(button, input);
		return container;
	},
	targets: { button: { selector: 'button' }, input: { selector: 'input' } },
	scenario: [
		{ action: { click: 'button' } },
		{ capture: 'clicked' },
		{ action: { fill: 'input', value: 'frame-value' } },
		{ capture: 'filled' },
	],
} satisfies SpecimenDefinition;

function namedButton(name: string): HTMLElement {
	const element = document.createElement('button');
	element.textContent = 'Action';
	element.setAttribute('aria-label', name);
	return element;
}

export const Named = { render: () => namedButton('Save') } satisfies SpecimenDefinition;
export const Renamed = { render: () => namedButton('Delete') } satisfies SpecimenDefinition;

function labeledInput(id: string, target = id): HTMLElement {
	const container = document.createElement('div');
	const label = document.createElement('label');
	label.htmlFor = target;
	label.textContent = 'Account';
	const input = document.createElement('input');
	input.id = id;
	container.append(label, input);
	return container;
}

export const GeneratedOne = {
	render: () => labeledInput('specimen-generated-41'),
} satisfies SpecimenDefinition;
export const GeneratedTwo = {
	render: () => labeledInput('specimen-generated-82'),
} satisfies SpecimenDefinition;
export const BrokenRelationship = {
	render: () => labeledInput('specimen-generated-82', 'missing-target'),
} satisfies SpecimenDefinition;

function overflow(width: number): HTMLElement {
	const container = document.createElement('div');
	container.dataset.probe = 'clip';
	container.style.cssText = `width: ${width}px; overflow: hidden;`;
	const content = document.createElement('div');
	content.style.cssText = 'width: 200px; white-space: nowrap;';
	content.textContent = 'Content which needs two hundred pixels';
	container.append(content);
	return container;
}

export const Spacious = { render: () => overflow(240) } satisfies SpecimenDefinition;
export const Clipped = { render: () => overflow(40) } satisfies SpecimenDefinition;

function interactiveButton(): HTMLElement {
	const container = document.createElement('div');
	const style = document.createElement('style');
	style.textContent =
		'.checkpoint-button { color: rgb(0, 0, 0); } .checkpoint-button:hover { color: rgb(255, 0, 0); } .checkpoint-button:focus { outline: 4px solid rgb(0, 0, 255); }';
	const button = document.createElement('button');
	button.className = 'checkpoint-button';
	button.textContent = 'Interact';
	container.append(style, button);
	return container;
}

export const Interactive = {
	render: interactiveButton,
	targets: { control: { selector: 'button' } },
	scenario: [
		{ action: { hover: 'control' } },
		{ capture: 'hovered' },
		{ action: { focus: 'control' } },
		{ capture: 'focused' },
	],
} satisfies SpecimenDefinition;

export const Viewport = {
	render: () => {
		const container = document.createElement('div');
		const style = document.createElement('style');
		style.textContent =
			'.viewport-button { width: 50vw; color: rgb(0, 0, 0); } @media (max-width: 600px) { .viewport-button { color: rgb(255, 0, 0); } }';
		const button = document.createElement('button');
		button.className = 'viewport-button';
		button.dataset.windowWidth = String(window.innerWidth);
		button.dataset.mobile = String(matchMedia('(max-width: 600px)').matches);
		button.textContent = 'Viewport';
		container.append(style, button);
		return container;
	},
} satisfies SpecimenDefinition;

export const Canvas = {
	render: () => {
		const canvas = document.createElement('canvas');
		canvas.width = 80;
		canvas.height = 40;
		const context = canvas.getContext('2d');
		if (context) {
			context.fillStyle = 'red';
			context.fillRect(0, 0, 80, 40);
		}
		return canvas;
	},
} satisfies SpecimenDefinition;
export const Closed = {
	render: () => document.createElement('specimen-closed-probe'),
} satisfies SpecimenDefinition;

export const AsyncReady = {
	render: (): MountHandle => {
		const element = document.createElement('p');
		element.textContent = 'Loading';
		return {
			element,
			ready: new Promise<void>((resolve) => {
				setTimeout(() => {
					element.textContent = 'Ready';
					resolve();
				}, 20);
			}),
		};
	},
} satisfies SpecimenDefinition;
/** An element defined only in its shadow root's scoped registry, never in the global one (#707). */
export const ScopedRegistry = {
	render: (): HTMLElement => {
		const registry = new CustomElementRegistry();
		registry.define(
			'specimen-scoped-probe',
			class extends HTMLElement {
				connectedCallback(): void {
					this.textContent = 'Scoped and defined';
				}
			}
		);
		const host = document.createElement('div');
		const root = host.attachShadow({
			mode: 'open',
			customElementRegistry: registry,
		} as ShadowRootInit);
		root.append(
			document.createElement('specimen-scoped-probe', {
				customElementRegistry: registry,
			} as ElementCreationOptions)
		);
		return host;
	},
} satisfies SpecimenDefinition;
class ProbeSwitch extends HTMLElement {
	constructor() {
		super();
		// Its role and name come only through ElementInternals: no attribute shows them.
		const internals = this.attachInternals();
		internals.role = 'switch';
		internals.ariaLabel = 'Wi-Fi';
		internals.ariaChecked = 'true';
	}
}
customElements.define('specimen-probe-switch', ProbeSwitch);
class ProbeSecret extends HTMLElement {
	constructor() {
		super();
		this.attachShadow({ mode: 'closed' }).innerHTML = '<button type="button">Hidden</button>';
	}
}
customElements.define('specimen-probe-secret', ProbeSecret);
/** Elements whose computed roles and names a capture records, each by its reference. */
export const Roles = {
	render: (): HTMLElement => {
		const element = document.createElement('div');
		element.innerHTML = `
			<specimen-probe-switch></specimen-probe-switch>
			<specimen-probe></specimen-probe>
			<label><input type="checkbox"> Accept terms</label>
			<div aria-hidden="true"><button type="button">Unseen</button></div>
			<specimen-probe-secret></specimen-probe-secret>
			<div><span>plain</span></div>`;
		return element;
	},
} satisfies SpecimenDefinition;
/** A modal dialog, open in a shadow root, which leaves the rest of the page inert (#662). */
export const ModalOpen = {
	render: (): MountHandle => {
		const element = document.createElement('div');
		const behind = document.createElement('p');
		behind.textContent = 'Behind the dialog';
		const host = document.createElement('div');
		const dialog = document.createElement('dialog');
		const heading = document.createElement('h2');
		heading.textContent = 'Palette';
		const button = document.createElement('button');
		button.textContent = 'Run';
		dialog.append(heading, button);
		host.attachShadow({ mode: 'open' }).append(dialog);
		element.append(behind, host);
		return {
			element,
			ready: new Promise<void>((resolve) =>
				requestAnimationFrame(() => {
					dialog.showModal();
					resolve();
				})
			),
		};
	},
} satisfies SpecimenDefinition;
export const ReadinessFailure = {
	render: (): MountHandle => ({
		element: document.createElement('p'),
		ready: Promise.reject(new Error('readiness-marker')),
	}),
} satisfies SpecimenDefinition;
export const ReadinessTimeout = {
	render: (): MountHandle => ({
		element: document.createElement('p'),
		ready: new Promise<void>(() => {}),
	}),
} satisfies SpecimenDefinition;
export const DisposalFailure = {
	render: (): MountHandle => ({
		element: document.createElement('p'),
		dispose: () => {
			throw new Error('disposal-marker');
		},
	}),
} satisfies SpecimenDefinition;

export const Animated = {
	render: () => {
		const container = document.createElement('div');
		const style = document.createElement('style');
		style.textContent =
			'@keyframes specimen-motion { from { transform: translateX(0); } to { transform: translateX(120px); } } .animated-probe { animation: specimen-motion 2s linear infinite; width: 40px; height: 20px; background: red; }';
		const animated = document.createElement('div');
		animated.className = 'animated-probe';
		container.append(style, animated);
		return container;
	},
} satisfies SpecimenDefinition;

export const UnsupportedPlay = {
	render: () => document.createElement('button'),
	play: () => {
		throw new Error('unsupported-play-executed');
	},
};

export const UnsupportedSlots = {
	render: () => document.createElement('button'),
	slots: { default: 'Must not disappear silently' },
};

function rejectPartialScenario(): MountHandle {
	const element = document.createElement('button');
	element.textContent = 'Do not activate';
	let clicked = false;
	element.addEventListener('click', () => {
		clicked = true;
	});
	return {
		element,
		dispose: () => {
			if (clicked) throw new Error('action-executed-before-validation');
		},
	};
}

export const UnsupportedExpectation = {
	render: rejectPartialScenario,
	targets: { control: { selector: 'button' } },
	scenario: [{ action: { click: 'control' } }, { expect: { event: 'click' } }],
};

export const UnsupportedCommand = {
	render: rejectPartialScenario,
	targets: { control: { selector: 'button' } },
	scenario: [{ action: { click: 'control' } }, { command: { runner: 'afd', name: 'todo-list' } }],
};

function animatedAncestor(target: HTMLElement): MountHandle {
	const style = document.createElement('style');
	style.textContent =
		'@keyframes specimen-ancestor-motion { from { transform: translateX(0); } to { transform: translateX(120px); } }';
	document.head.append(style);
	const previous = target.style.getPropertyValue('animation');
	const priority = target.style.getPropertyPriority('animation');
	target.style.animation = 'specimen-ancestor-motion 2s linear infinite';
	const element = document.createElement('button');
	element.textContent = 'Ancestor animation';
	return {
		element,
		dispose: () => {
			target.style.setProperty('animation', previous, priority);
			style.remove();
		},
	};
}

export const BodyAnimated = {
	render: () => animatedAncestor(document.body),
} satisfies SpecimenDefinition;
export const HtmlAnimated = {
	render: () => animatedAncestor(document.documentElement),
} satisfies SpecimenDefinition;

export const DeclarativeClosed = {
	render: () => {
		const element = document.createElement('section') as HTMLElement & {
			setHTMLUnsafe(html: string): void;
		};
		if (typeof element.setHTMLUnsafe !== 'function') {
			throw new Error('Native declarative shadow DOM API unavailable');
		}
		element.setHTMLUnsafe(
			'<div><template shadowrootmode="closed"><button>Opaque declarative internals</button></template></div>'
		);
		return element;
	},
} satisfies SpecimenDefinition;

class DelegatedColor extends HTMLElement {
	constructor() {
		super();
		const root = this.attachShadow({ mode: 'open', delegatesFocus: true });
		root.innerHTML = '<div inert><input type="color" aria-label="Colour"></div>';
	}
}
customElements.define('specimen-delegated-color', DelegatedColor);

/**
 * Playwright 1.65's fill (#901). Each control starts inert or read-only and is released 300 ms
 * after the fill before it, so a fill that waits records `false` for the state when its input arrives. The
 * nested editor records the element that has focus, and a malformed date fills as empty.
 */
export const Actionable = {
	render: () => {
		const container = document.createElement('div');
		const record = (name: string, value: string) => {
			container.dataset[name] = value;
		};
		const gate = document.createElement('div');
		gate.inert = true;
		const date = document.createElement('input');
		date.type = 'date';
		date.setAttribute('aria-label', 'Date');
		// Each control is released 300 ms after the fill before it lands, so every fill starts
		// while its own control is still held.
		const release = (action: () => void) => setTimeout(action, 300);
		date.addEventListener('input', () => {
			record('dateInert', String(gate.inert));
			release(() => wrapper()?.removeAttribute('inert'));
		});
		gate.append(date);
		const delegated = document.createElement('specimen-delegated-color');
		delegated.setAttribute('role', 'textbox');
		delegated.setAttribute('aria-label', 'Colour field');
		const wrapper = () => delegated.shadowRoot?.querySelector('div');
		delegated.addEventListener('input', () => {
			record('delegatedInert', String(wrapper()?.hasAttribute('inert')));
			release(() => readonly.removeAttribute('aria-readonly'));
		});
		const readonly = document.createElement('div');
		readonly.id = 'readonly';
		readonly.contentEditable = 'true';
		readonly.setAttribute('role', 'textbox');
		readonly.setAttribute('aria-label', 'Notes');
		readonly.setAttribute('aria-readonly', 'TRUE');
		readonly.addEventListener('input', () =>
			record('readonlyAtInput', String(readonly.hasAttribute('aria-readonly')))
		);
		const outer = document.createElement('div');
		outer.id = 'outer';
		outer.contentEditable = 'true';
		outer.setAttribute('aria-label', 'Editor');
		const inner = document.createElement('span');
		inner.id = 'inner';
		inner.contentEditable = 'true';
		inner.textContent = 'old';
		outer.append(inner);
		outer.addEventListener('input', () => record('editorFocus', document.activeElement?.id ?? ''));
		const malformed = document.createElement('input');
		malformed.type = 'date';
		malformed.id = 'malformed';
		malformed.setAttribute('aria-label', 'Malformed');
		malformed.addEventListener('input', () => record('malformedValue', malformed.value));
		container.append(gate, delegated, readonly, outer, malformed);
		release(() => {
			gate.inert = false;
		});
		return container;
	},
	targets: {
		date: { selector: 'input[type=date]:not(#malformed)' },
		delegated: { selector: 'specimen-delegated-color' },
		readonly: { selector: '#readonly' },
		inner: { selector: '#inner' },
		malformed: { selector: '#malformed' },
	},
	scenario: [
		{ action: { fill: 'date', value: '2026-11-29' } },
		{ action: { fill: 'delegated', value: '#00ff00' } },
		{ action: { fill: 'readonly', value: 'note' } },
		{ action: { fill: 'inner', value: 'new' } },
		{ action: { fill: 'malformed', value: 'not-a-date' } },
		{ capture: 'filled' },
	],
} satisfies SpecimenDefinition;

/** A dedicated worker reports its `navigator.language`, which Playwright 1.65 sets to the locale. */
export const WorkerLocale = {
	render: (): MountHandle => {
		const element = document.createElement('p');
		element.textContent = 'Worker';
		const source = 'postMessage(navigator.language)';
		const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
		return {
			element,
			ready: new Promise<void>((resolve) => {
				worker.onmessage = (event) => {
					element.dataset.workerLanguage = String(event.data);
					element.dataset.pageLanguage = navigator.language;
					worker.terminate();
					resolve();
				};
			}),
		};
	},
} satisfies SpecimenDefinition;

import '@lushly-dev/violet-elements/button/define';
import '@lushly-dev/violet-elements/checkbox/define';
import '@lushly-dev/violet-elements/slider/define';
import '@lushly-dev/violet-elements/text-field/define';
import '@lushly-dev/violet-elements/theme/define';
import type { VioletButton } from '@lushly-dev/violet-elements/button';
import type { VioletCheckbox } from '@lushly-dev/violet-elements/checkbox';
import type { VioletSlider } from '@lushly-dev/violet-elements/slider';
import type { VioletTextField } from '@lushly-dev/violet-elements/text-field';
import { drawPreview } from './preview.js';
import { bindEditor } from './property-editor.js';
import { createSession, type PropertyId } from './session.js';
import './inspector.css';

export function inspector(id: PropertyId, theme: unknown) {
	const audio = id === 'gain';
	const root = document.createElement('violet-theme');
	root.setAttribute('preset', theme === 'high-contrast' || theme === 'dark' ? theme : 'light');
	root.innerHTML = `
    <div class="property-bench">
      <article aria-label="${audio ? 'Track' : 'Layer'} inspector">
        <header>
          <div>
            <span class="kind">${audio ? 'Track 02' : 'Layer 03'}</span>
            <h1>${audio ? 'Lead guitar' : 'Setting sun'}</h1>
          </div>
          <div class="actions">
            <violet-button class="undo" appearance="secondary">Undo</violet-button>
            <violet-button class="reset" appearance="quiet">Reset</violet-button>
          </div>
        </header>
        <figure>
          <canvas width="1440" height="492" aria-hidden="true"></canvas>
          <figcaption></figcaption>
        </figure>
        <div class="editor">
          <violet-slider></violet-slider>
          <violet-text-field class="exact" type="number" required></violet-text-field>
        </div>
        <p role="status"></p>
        <dl>
          <div><dt>Previews</dt><dd data-count="previews"></dd></div>
          <div><dt>Requests</dt><dd data-count="requests"></dd></div>
          <div><dt>Accepted</dt><dd data-count="accepted"></dd></div>
          <div><dt>Undo depth</dt><dd data-count="undo"></dd></div>
        </dl>
        <details>
          <summary>Test controls and activity</summary>
          <div class="diagnostics">
            <form>
              <violet-text-field class="target" type="number" required></violet-text-field>
              <div class="actions">
                <violet-button class="fill">Fill</violet-button>
                <violet-button class="restore" appearance="secondary" disabled>Restore</violet-button>
              </div>
              <violet-checkbox>Reject next edit</violet-checkbox>
            </form>
            <div>
              <h2>Recent events</h2>
              <ol></ol>
            </div>
          </div>
        </details>
      </article>
    </div>`;

	function find<T extends HTMLElement>(selector: string): T {
		const element = root.querySelector<T>(selector);
		if (!element) throw new Error(`Inspector is missing ${selector}`);
		return element;
	}

	const canvas = find<HTMLCanvasElement>('canvas');
	const caption = find('figcaption');
	const status = find('[role=status]');
	const undo = find<VioletButton>('.undo');
	const reject = find<VioletCheckbox>('violet-checkbox');
	const log = find('ol');
	const session = createSession(id, render);
	const { property, counts } = session;
	const synchronize = bindEditor(
		find<VioletSlider>('violet-slider'),
		find<VioletTextField>('.exact'),
		{
			property,
			get value() {
				return session.value;
			},
			setDraft: session.setDraft,
			edit: session.edit,
			preview(value) {
				session.preview(value);
				status.textContent = '';
				show(value);
			},
		}
	);

	function show(value: number) {
		drawPreview(canvas, id, value);
		caption.textContent = property.format(value);
		for (const [key, count] of Object.entries({ ...counts, undo: session.undoCount })) {
			find(`[data-count="${key}"]`).textContent = String(count);
		}
		log.replaceChildren(
			...session.recent.map((entry) => {
				const item = document.createElement('li');
				const number = document.createElement('strong');
				number.textContent = property.format(entry.value);
				item.append(entry.outcome, number);
				return item;
			})
		);
		if (!log.childElementCount) {
			const empty = document.createElement('li');
			empty.textContent = 'No edits yet.';
			log.append(empty);
		}
	}

	function render() {
		synchronize();
		show(session.value);
		undo.disabled = session.undoCount === 0;
		reject.checked = session.rejectNext;
		status.textContent =
			session.recent[0]?.outcome === 'Rejected'
				? `Edit rejected. Kept ${property.format(session.value)}.`
				: '';
	}

	undo.addEventListener('click', session.undo);
	reject.addEventListener('change', () => {
		session.rejectNext = reject.checked;
	});

	// Use the registered AFD commands, including their revision checks, for the manual agent trial.
	const [list, set, restore] = session.commands;
	const target = find<VioletTextField>('.target');
	const restoreButton = find<VioletButton>('.restore');
	target.label = `Agent value (${property.unit})`;
	target.min = String(property.min);
	target.max = String(property.max);
	target.step = String(property.step);
	const actor = { actor: { kind: 'agent' as const } };
	let restoreRev: string | undefined;

	function reset() {
		restoreRev = undefined;
		restoreButton.disabled = true;
		target.value = String(property.sample);
		session.reset();
	}

	async function fill() {
		if (!target.reportValidity() || !target.value) {
			status.textContent = 'Enter a valid agent value.';
			return;
		}
		const rev = (await list.handler({ limit: 1, offset: 0 }, actor)).data?.controls[0]?.rev;
		if (!rev) return;
		const result = await set.handler({ values: [{ id, value: Number(target.value), rev }] }, actor);
		if (!result.success) {
			status.textContent = 'Fill declined. Check the value and finish any pending edit.';
			return;
		}
		const change = result.data?.changed[0];
		if (change) {
			restoreRev = change.rev;
			restoreButton.disabled = false;
		}
		status.textContent = change ? 'Agent fill applied.' : 'Already at this value.';
	}

	find('form').addEventListener('submit', (event) => {
		event.preventDefault();
		void fill();
	});
	target.addEventListener('keydown', (event) => {
		if (event.key !== 'Enter' || event.isComposing) return;
		event.preventDefault();
		void fill();
	});
	find('.fill').addEventListener('click', fill);
	restoreButton.addEventListener('click', async () => {
		if (!restoreRev) return;
		const result = await restore.handler(
			{ controls: [{ id, rev: restoreRev }] },
			{ actor: { kind: 'human' } }
		);
		status.textContent = result.data?.restored.length
			? 'Previous value restored.'
			: 'Could not restore. Kept the current value.';
		restoreRev = undefined;
		restoreButton.disabled = true;
	});
	find('.reset').addEventListener('click', reset);
	reset();
	return root;
}

/**
 * Controls Phase B & View-State element binder in real Chromium (#2488, #2275):
 *
 * 1. A person's change and an agent's reach the same listener (native controls + custom element).
 * 2. Controlled inputs in React 19 (text, number, textarea, select, checkbox, radio) follow
 *    `control-set` and `control-restore` without reverting on re-render.
 * 3. A person's typing and a script's write each give the control a new `rev`, refusing stale writes.
 * 4. The registry's `onChange` notice carries the caller's actor, rev, and source (distinguishing
 *    `set` from `restore` and direct `control` edits, and never emitting for secrets).
 * 5. A property and its event bound to a view-state id via `bindViewState` read and write both ways.
 * 6. An unbound control (outside the container, unlabeled, hidden input, file, button, or removed
 *    from the document) is never listed, and hidden/inert/closed-details controls list as `hidden`
 *    while controls scrolled below the fold remain editable.
 *
 * Needs a built `dist` (`pnpm test:hosted:local` builds first) and Playwright's Chromium.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const browserDirectory = fileURLToPath(new URL('.', import.meta.url));
const ORIGIN = 'https://afd-binder.test';

const pageScript = `
import { createDirectClient } from '@lushly-dev/afd-client';
import { createDirectRegistry } from '@lushly-dev/afd-server/direct';
import { bindViewState, ViewStateRegistry } from '@lushly-dev/afd-view-state';
import { createViewStateCommands } from '@lushly-dev/afd-view-state/commands';
import { bindControl, bindControls, ControlRegistry } from '@lushly-dev/afd-view-state/controls';
import { createControlCommands } from '@lushly-dev/afd-view-state/controls/commands';
import { createElement, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

// ── Custom element following Settable / Announced / Quiet ────────────────────
class WorkshopRating extends HTMLElement {
	#value = 3;
	static events = ['rating-change'];
	get value() {
		return this.#value;
	}
	set value(next) {
		this.#value = Number(next);
		this.setAttribute('data-value', String(this.#value));
	}
	pickByPerson(next) {
		this.value = next;
		this.dispatchEvent(new CustomEvent('rating-change', { bubbles: true, composed: true, detail: { value: this.#value } }));
	}
}
customElements.define('workshop-rating', WorkshopRating);

// ── Custom element for bindViewState ─────────────────────────────────────────
class PanelDrawer extends HTMLElement {
	#open = false;
	#tab = 'info';
	get open() { return this.#open; }
	set open(next) {
		this.#open = Boolean(next);
		this.setAttribute('data-open', String(this.#open));
	}
	get tab() { return this.#tab; }
	set tab(next) {
		this.#tab = String(next);
		this.setAttribute('data-tab', this.#tab);
	}
	toggleByPerson() {
		this.open = !this.open;
		this.dispatchEvent(new CustomEvent('change', { bubbles: true, composed: true, detail: { open: this.#open, tab: this.#tab } }));
	}
}
customElements.define('panel-drawer', PanelDrawer);

// ── 1. Native + Custom Element Form ──────────────────────────────────────────
window.setupNativeForm = () => {
	document.body.innerHTML = \`
		<form id="booking-form">
			<label for="attendee">Full name</label>
			<input id="attendee" name="attendee" type="text" value="Initial" required />

			<label for="email">Email</label>
			<input id="email" name="email" type="email" value="" aria-describedby="email-help" />
			<span id="email-help">We send your confirmation here</span>
			<span id="email-err"></span>

			<label for="seats">Seats</label>
			<input id="seats" name="seats" type="number" min="1" max="5" value="" required />

			<label>Notes <textarea id="notes" name="notes" maxlength="100"></textarea></label>

			<label>Session
				<select id="session" name="session">
					<option value="" disabled selected>Choose...</option>
					<option value="morning">Morning</option>
					<option value="afternoon">Afternoon</option>
				</select>
			</label>

			<label>Topics
				<select id="topics" name="topics" multiple>
					<option value="mcp">MCP</option>
					<option value="cli">CLI</option>
					<option value="ui">UI</option>
				</select>
			</label>

			<label><input id="agree" name="agree" type="checkbox" /> Agree to terms</label>

			<fieldset>
				<legend>Track</legend>
				<label><input type="radio" name="track" value="core" /> Core</label>
				<label><input type="radio" name="track" value="web" /> Web</label>
			</fieldset>

			<fieldset>
				<legend>Dietary</legend>
				<label><input type="checkbox" name="diet" value="vegan" /> Vegan</label>
				<label><input type="checkbox" name="diet" value="halal" /> Halal</label>
			</fieldset>

			<label for="secret-pw">Password</label>
			<input id="secret-pw" name="password" type="password" value="hunter2" />

			<label for="secret-card">Card</label>
			<input id="secret-card" name="card" type="text" autocomplete="billing cc-number" value="4111" />

			<div hidden>
				<label for="hidden-field">Hidden note</label>
				<input id="hidden-field" name="hidden-field" type="text" value="nope" />
			</div>

			<details id="closed-section">
				<summary>Extra</summary>
				<label for="details-field">In details</label>
				<input id="details-field" name="details-field" type="text" value="" />
			</details>

			<div style="margin-top: 2400px">
				<label for="below-fold">Below fold</label>
				<input id="below-fold" name="below-fold" type="text" value="" />
			</div>

			<input id="unlabeled" name="unlabeled" type="text" value="skip-me" />
			<input type="hidden" name="csrf" value="tok" />
			<input type="file" name="upload" aria-label="Upload" />
			<button type="submit">Book</button>

			<workshop-rating id="rating" name="rating" aria-label="Rating"></workshop-rating>
		</form>

		<form id="unbound-form">
			<label for="outside">Outside</label>
			<input id="outside" name="outside" type="text" value="never-listed" />
		</form>
	\`;

	const form = document.getElementById('booking-form');
	const listenerCalls = [];
	form.addEventListener('change', (e) => {
		const target = e.target;
		listenerCalls.push({
			type: e.type,
			name: target?.name || target?.id || target?.tagName,
			value: target?.type === 'checkbox' ? target.checked : target?.value,
		});
	});
	form.addEventListener('rating-change', (e) => {
		listenerCalls.push({ type: 'rating-change', name: e.target?.id, value: e.detail?.value });
	});

	// App validation rule on email: shows aria-errormessage when set to taken@example.org
	const emailInput = document.getElementById('email');
	const emailErr = document.getElementById('email-err');
	emailInput.addEventListener('change', () => {
		if (emailInput.value === 'taken@example.org') {
			emailInput.setAttribute('aria-invalid', 'true');
			emailInput.setAttribute('aria-errormessage', 'email-err');
			emailErr.textContent = 'That address already has a booking';
		} else {
			emailInput.removeAttribute('aria-invalid');
			emailInput.removeAttribute('aria-errormessage');
			emailErr.textContent = '';
		}
	});

	const controls = new ControlRegistry();
	const notices = [];
	controls.onChange((notice) => notices.push(notice));
	const skipped = [];
	const unbind = bindControls(controls, form, {
		screen: 'Book a workshop seat',
		command: 'workshop-book',
		contracts: {
			'workshop-rating': {
				kind: 'number',
				property: 'value',
				event: 'rating-change',
			},
		},
		onSkip: (s) => skipped.push({ id: s.id, reason: s.reason }),
	});

	const registry = createDirectRegistry(createControlCommands(controls));
	const agent = createDirectClient(registry, { actor: { kind: 'agent', id: 'assistant-1' } });
	const human = createDirectClient(registry, { actor: { kind: 'human', id: 'person-1' } });

	window.__native = {
		controls,
		agent,
		human,
		listenerCalls,
		notices,
		skipped,
		unbind,
		list: () => agent.call('control-list', { limit: 100 }),
		set: (values) => agent.call('control-set', { values }),
		restoreAsHuman: (controlsArg) => human.call('control-restore', { controls: controlsArg }),
		restoreAsAgent: (controlsArg) => agent.call('control-restore', { controls: controlsArg }),
	};
};

// ── 2. React 19 Controlled Form ──────────────────────────────────────────────
window.setupReactForm = async () => {
	document.body.innerHTML = '<div id="react-root"></div>';
	const controls = new ControlRegistry();
	const registry = createDirectRegistry(createControlCommands(controls));
	const agent = createDirectClient(registry, { actor: { kind: 'agent' } });
	const human = createDirectClient(registry, { actor: { kind: 'human' } });

	let latestState = null;
	let unbindForm = null;

	function ControlledForm() {
		const formRef = useRef(null);
		const [name, setName] = useState('Ada');
		const [seats, setSeats] = useState('1');
		const [notes, setNotes] = useState('');
		const [session, setSession] = useState('morning');
		const [agree, setAgree] = useState(false);
		const [plan, setPlan] = useState('free');
		const [promo, setPromo] = useState('');

		latestState = { name, seats, notes, session, agree, plan, promo };

		useEffect(() => {
			if (!formRef.current) return;
			unbindForm = bindControls(controls, formRef.current, { screen: 'React Form' });
			return () => unbindForm?.();
		}, []);

		return createElement(
			'form',
			{ ref: formRef, id: 'react-form' },
			createElement('label', { htmlFor: 'r-name' }, 'Name'),
			createElement('input', {
				id: 'r-name',
				name: 'name',
				type: 'text',
				value: name,
				onChange: (e) => setName(e.target.value),
			}),
			createElement('label', { htmlFor: 'r-seats' }, 'Seats'),
			createElement('input', {
				id: 'r-seats',
				name: 'seats',
				type: 'number',
				min: 1,
				max: 10,
				value: seats,
				onChange: (e) => setSeats(e.target.value),
			}),
			createElement('label', { htmlFor: 'r-notes' }, 'Notes'),
			createElement('textarea', {
				id: 'r-notes',
				name: 'notes',
				value: notes,
				onChange: (e) => setNotes(e.target.value),
			}),
			createElement('label', { htmlFor: 'r-session' }, 'Session'),
			createElement(
				'select',
				{
					id: 'r-session',
					name: 'session',
					value: session,
					onChange: (e) => setSession(e.target.value),
				},
				createElement('option', { value: 'morning' }, 'Morning'),
				createElement('option', { value: 'afternoon' }, 'Afternoon')
			),
			createElement(
				'label',
				null,
				createElement('input', {
					id: 'r-agree',
					name: 'agree',
					type: 'checkbox',
					checked: agree,
					onChange: (e) => setAgree(e.target.checked),
				}),
				'Agree'
			),
			agree
				? createElement(
						'div',
						null,
						createElement('label', { htmlFor: 'r-promo' }, 'Promo'),
						createElement('input', {
							id: 'r-promo',
							name: 'promo',
							type: 'text',
							value: promo,
							onChange: (e) => setPromo(e.target.value),
						})
					)
				: null,
			createElement(
				'fieldset',
				null,
				createElement('legend', null, 'Plan'),
				createElement(
					'label',
					null,
					createElement('input', {
						type: 'radio',
						name: 'plan',
						value: 'free',
						checked: plan === 'free',
						onChange: () => setPlan('free'),
					}),
					'Free'
				),
				createElement(
					'label',
					null,
					createElement('input', {
						type: 'radio',
						name: 'plan',
						value: 'pro',
						checked: plan === 'pro',
						onChange: () => setPlan('pro'),
					}),
					'Pro'
				)
			),
			createElement('output', { id: 'react-mirror' }, JSON.stringify(latestState))
		);
	}

	const root = createRoot(document.getElementById('react-root'));
	root.render(createElement(ControlledForm));
	await new Promise((r) => setTimeout(r, 50));

	window.__react = {
		agent,
		human,
		getState: () => JSON.parse(document.getElementById('react-mirror').textContent),
		getDom: () => ({
			name: document.getElementById('r-name').value,
			seats: document.getElementById('r-seats').value,
			notes: document.getElementById('r-notes').value,
			session: document.getElementById('r-session').value,
			agree: document.getElementById('r-agree').checked,
			plan: document.querySelector('input[name="plan"]:checked')?.value ?? '',
			promo: document.getElementById('r-promo')?.value ?? '',
		}),
		cleanup: () => root.unmount(),
	};
};

// ── 3. View-State Element Binder ─────────────────────────────────────────────
window.setupViewStateBinder = () => {
	document.body.innerHTML = '<panel-drawer id="drawer"></panel-drawer>';
	const drawer = document.getElementById('drawer');
	const appEvents = [];
	drawer.addEventListener('change', (e) => appEvents.push(e.detail));

	const viewState = new ViewStateRegistry();
	const externalChanges = [];
	const unbind = bindViewState(viewState, 'drawer', drawer, {
		properties: ['open', 'tab'],
		event: 'change',
		onChange: (state) => externalChanges.push(state),
	});
	const direct = createDirectRegistry(createViewStateCommands(viewState));
	const client = createDirectClient(direct, { actor: { kind: 'agent' } });

	window.__viewState = {
		drawer,
		viewState,
		client,
		appEvents,
		externalChanges,
		unbind,
	};
};
`;

test('Controls Phase B binder and view-state binder pass all browser requirements in Chromium', {
	timeout: 90_000,
}, async () => {
	const bundled = await build({
		stdin: { contents: pageScript, resolveDir: browserDirectory, sourcefile: 'binder-browser.js' },
		bundle: true,
		platform: 'browser',
		format: 'iife',
		write: false,
		logLevel: 'silent',
		define: { 'process.env.NODE_ENV': '"development"' },
	});
	const script = bundled.outputFiles[0].text;
	assert.doesNotMatch(script, /require\(["']node:/);

	const browser = await chromium.launch({ headless: true });
	try {
		const page = await browser.newPage();
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));

		await page.route(`${ORIGIN}/**`, (route) =>
			route.fulfill({
				contentType: 'text/html',
				body: `<!doctype html><meta charset="utf-8"><script>${script.replaceAll('</script', '<\\/script')}</script>`,
			})
		);
		await page.goto(`${ORIGIN}/`);

		// ── Suite 1: Native controls, custom elements, listeners, rev, notices, unbound/hidden ──
		await page.evaluate(() => window.setupNativeForm());

		const initial = await page.evaluate(() => window.__native.list());
		assert.equal(initial.success, true);
		const ids = initial.data.controls.map((c) => c.id);

		// Unbound controls (outside form, unlabeled, hidden input, file, submit button) are NEVER listed.
		for (const forbidden of ['outside', 'unlabeled', 'csrf', 'upload']) {
			assert.equal(ids.includes(forbidden), false, `${forbidden} should not be listed`);
		}
		assert.deepEqual(await page.evaluate(() => window.__native.skipped), [
			{ id: 'unlabeled', reason: 'no-label' },
		]);

		// Verify kinds, labels (wrapping <label> excludes <option> text!), secrets, hidden vs below-fold.
		const byId = Object.fromEntries(initial.data.controls.map((c) => [c.id, c]));
		assert.equal(byId.session.label, 'Session');
		assert.equal(byId.session.kind, 'choice');
		assert.equal(byId.topics.kind, 'choices');
		assert.equal(byId.agree.kind, 'boolean');
		assert.equal(byId.track.kind, 'choice');
		assert.equal(byId.track.label, 'Track');
		assert.equal(byId.diet.kind, 'choices');
		assert.equal(byId.diet.label, 'Dietary');
		assert.equal(byId.seats.kind, 'number');
		assert.equal(byId.seats.value, '');
		assert.equal(byId.email.format, 'email');
		assert.equal(byId.email.description, 'We send your confirmation here');
		assert.equal(byId.rating.kind, 'number');
		assert.equal(byId.rating.value, 3);
		assert.equal(byId.password.secret, true);
		assert.equal('value' in byId.password, false);
		assert.equal('rev' in byId.password, false);
		assert.equal(byId.card.secret, true);
		assert.equal('value' in byId.card, false);
		assert.equal(byId['hidden-field'].hidden, true);
		assert.equal(byId['details-field'].hidden, true);
		assert.equal(byId['below-fold'].hidden, undefined);

		// Person types into attendee and selects custom element -> reaches app listener & gives new rev & human notice.
		await page.locator('#attendee').fill('Maya');
		await page.locator('#attendee').blur();
		await page.evaluate(() => document.getElementById('rating').pickByPerson(5));

		const afterPerson = await page.evaluate(async () => ({
			list: await window.__native.list(),
			staleAttempt: await window.__native.set([
				{
					id: 'attendee',
					value: 'Stale',
					rev: `${(await window.__native.list()).data.controls[0].rev}-old`,
				},
			]),
			listenerCalls: [...window.__native.listenerCalls],
			notices: [...window.__native.notices],
		}));
		const byIdAfterPerson = Object.fromEntries(
			afterPerson.list.data.controls.map((c) => [c.id, c])
		);
		assert.notEqual(byIdAfterPerson.attendee.rev, byId.attendee.rev);
		assert.notEqual(byIdAfterPerson.rating.rev, byId.rating.rev);
		assert.equal(afterPerson.staleAttempt.error?.code, 'CONFLICT');

		// Person's own edits reach the same form/custom-element listeners that agent writes reach!
		assert.ok(
			afterPerson.listenerCalls.some(
				(e) => e.type === 'change' && e.name === 'attendee' && e.value === 'Maya'
			),
			'person typing into #attendee must reach the form change listener'
		);
		assert.ok(
			afterPerson.listenerCalls.some(
				(e) => e.type === 'rating-change' && e.name === 'rating' && e.value === 5
			),
			'person changing custom element must reach the form rating-change listener'
		);

		// Person's notices carry { kind: 'human' } and source: 'control'.
		const personAttendeeNotice = afterPerson.notices.find((n) => n.id === 'attendee');
		assert.equal(personAttendeeNotice.actor?.kind, 'human');
		assert.equal(personAttendeeNotice.source, 'control');
		assert.equal(personAttendeeNotice.value, 'Maya');
		assert.equal(personAttendeeNotice.previous, 'Initial');

		// Person typing into a secret password field — even after a "Show password" toggle switches
		// type to "text" — emits ZERO notices and keeps the control secret (no value/rev leaked).
		const noticeCountBeforePw = afterPerson.notices.length;
		await page.locator('#secret-pw').fill('new-secret');
		const afterShowPw = await page.evaluate(async () => {
			const pw = document.getElementById('secret-pw');
			pw.type = 'text';
			const list = await window.__native.list();
			return {
				pw: list.data.controls.find((c) => c.id === 'password'),
				noticeCount: window.__native.notices.length,
			};
		});
		assert.equal(afterShowPw.noticeCount, noticeCountBeforePw);
		assert.deepEqual(afterShowPw.pw, {
			id: 'password',
			kind: 'text',
			label: 'Password',
			secret: true,
		});

		// Script write (with NO event dispatched) gives a new rev on the next read and refuses the old rev.
		const revBeforeScript = byIdAfterPerson.attendee.rev;
		await page.evaluate(() => {
			document.getElementById('attendee').value = 'Scripted';
		});
		const afterScript = await page.evaluate(
			async (oldRev) => ({
				stale: await window.__native.set([{ id: 'attendee', value: 'Overwrite', rev: oldRev }]),
				fresh: await window.__native.list(),
			}),
			revBeforeScript
		);
		assert.equal(afterScript.stale.error?.code, 'CONFLICT');
		const byIdAfterScript = Object.fromEntries(
			afterScript.fresh.data.controls.map((c) => [c.id, c])
		);
		assert.notEqual(byIdAfterScript.attendee.rev, revBeforeScript);
		assert.equal(byIdAfterScript.attendee.value, 'Scripted');

		// Agent writes native controls + custom element + below-fold -> reaches THE SAME listener & emits agent notices!
		const listenerCountBeforeAgent = await page.evaluate(
			() => window.__native.listenerCalls.length
		);
		const agentFill = await page.evaluate(async () => {
			const list = await window.__native.list();
			const rev = Object.fromEntries(list.data.controls.map((c) => [c.id, c.rev]));
			return window.__native.set([
				{ id: 'attendee', value: 'Ada Okafor', rev: rev.attendee },
				{ id: 'email', value: 'taken@example.org', rev: rev.email },
				{ id: 'seats', value: 2, rev: rev.seats },
				{ id: 'notes', value: 'Front row', rev: rev.notes },
				{ id: 'session', value: 'Afternoon', rev: rev.session },
				{ id: 'topics', value: ['mcp', 'ui'], rev: rev.topics },
				{ id: 'agree', value: true, rev: rev.agree },
				{ id: 'track', value: 'Web', rev: rev.track },
				{ id: 'diet', value: ['Vegan'], rev: rev.diet },
				{ id: 'below-fold', value: 'Reached', rev: rev['below-fold'] },
				{ id: 'rating', value: 4, rev: rev.rating },
			]);
		});
		assert.equal(agentFill.success, true);
		assert.equal(agentFill.data.changed.length, 11);
		// Email listener ran synchronously and its aria-errormessage came back in changed!
		const emailChange = agentFill.data.changed.find((c) => c.id === 'email');
		assert.equal(emailChange.error, 'That address already has a booking');

		const afterAgent = await page.evaluate(
			(beforeCount) => ({
				newListeners: window.__native.listenerCalls.slice(beforeCount),
				notices: window.__native.notices.slice(-11),
			}),
			listenerCountBeforeAgent
		);
		// The same form listener heard the agent's changes (including custom element rating-change)!
		assert.ok(
			afterAgent.newListeners.some((e) => e.name === 'attendee' && e.value === 'Ada Okafor')
		);
		assert.ok(afterAgent.newListeners.some((e) => e.name === 'session' && e.value === 'afternoon'));
		assert.ok(
			afterAgent.newListeners.some(
				(e) => e.name === 'rating' && e.type === 'rating-change' && e.value === 4
			)
		);
		// Every notice carries the agent's actor and source: 'set'.
		for (const notice of afterAgent.notices) {
			assert.deepEqual(notice.actor, { kind: 'agent', id: 'assistant-1' });
			assert.equal(notice.source, 'set');
			assert.ok(typeof notice.rev === 'string' && notice.rev.length > 0);
		}

		// Restore as agent carries source: 'restore' (distinguished from 'set') and puts values back.
		const restoreRes = await page.evaluate(async (undoArgs) => {
			const res = await window.__native.restoreAsAgent(undoArgs.controls);
			return { res, notices: window.__native.notices.slice(-11) };
		}, agentFill.undoArgs);
		assert.equal(restoreRes.res.success, true);
		assert.equal(restoreRes.res.data.restored.length, 11);
		for (const notice of restoreRes.notices) {
			assert.deepEqual(notice.actor, { kind: 'agent', id: 'assistant-1' });
			assert.equal(notice.source, 'restore');
		}
		assert.equal(await page.locator('#seats').inputValue(), '');

		// Removing an element from the document unbinds it synchronously before the next command,
		// and re-attaching the same subtree later re-binds it automatically with a fresh rev.
		const afterRemovalAndReattach = await page.evaluate(async () => {
			const form = document.getElementById('booking-form');
			const notesWrapper = document.getElementById('notes').parentElement;
			const beforeRev = (await window.__native.list()).data.controls.find(
				(c) => c.id === 'notes'
			).rev;
			notesWrapper.remove();
			const whileRemoved = await window.__native.list();
			await new Promise((r) => setTimeout(r, 20));
			form.appendChild(notesWrapper);
			await new Promise((r) => setTimeout(r, 20));
			const afterReattach = await window.__native.list();
			return {
				beforeRev,
				listedWhileRemoved: whileRemoved.data.controls.some((c) => c.id === 'notes'),
				reattached: afterReattach.data.controls.find((c) => c.id === 'notes'),
			};
		});
		assert.equal(afterRemovalAndReattach.listedWhileRemoved, false);
		assert.ok(afterRemovalAndReattach.reattached, 're-attached element should be bound again');
		assert.notEqual(afterRemovalAndReattach.reattached.rev, afterRemovalAndReattach.beforeRev);

		// A radio mounted later joins the group bound under its name, and can be listed and set.
		const lateRadio = await page.evaluate(async () => {
			const web = document.querySelector('#booking-form input[name="track"][value="web"]');
			const label = web.parentElement.cloneNode(true);
			const late = label.querySelector('input');
			late.value = 'ops';
			late.checked = false;
			label.lastChild.textContent = ' Ops';
			web.parentElement.before(label);
			await new Promise((r) => setTimeout(r, 20));
			const track = (await window.__native.list()).data.controls.find((c) => c.id === 'track');
			const set = await window.__native.set([{ id: 'track', value: 'Ops', rev: track.rev }]);
			const checked = document.querySelector('#booking-form input[name="track"]:checked').value;
			return { choices: track.choices.map((c) => c.value), success: set.success, checked };
		});
		assert.deepEqual(lateRadio, {
			choices: ['core', 'ops', 'web'],
			success: true,
			checked: 'ops',
		});

		// ── Suite 2: React 19 controlled inputs follow control-set and control-restore ──
		await page.evaluate(() => window.setupReactForm());
		const reactSet = await page.evaluate(async () => {
			const list = await window.__react.agent.call('control-list', { limit: 100 });
			const rev = Object.fromEntries(list.data.controls.map((c) => [c.id, c.rev]));
			const set = await window.__react.agent.call('control-set', {
				values: [
					{ id: 'name', value: 'Grace Hopper', rev: rev.name },
					{ id: 'seats', value: 4, rev: rev.seats },
					{ id: 'notes', value: 'Compiler notes', rev: rev.notes },
					{ id: 'session', value: 'Afternoon', rev: rev.session },
					{ id: 'agree', value: true, rev: rev.agree },
					{ id: 'plan', value: 'Pro', rev: rev.plan },
				],
			});
			await new Promise((r) => setTimeout(r, 20));
			return {
				set,
				state: window.__react.getState(),
				dom: window.__react.getDom(),
			};
		});
		assert.equal(reactSet.set.success, true);
		assert.deepEqual(reactSet.state, {
			name: 'Grace Hopper',
			seats: '4',
			notes: 'Compiler notes',
			session: 'afternoon',
			agree: true,
			plan: 'pro',
			promo: '',
		});
		assert.deepEqual(reactSet.dom, reactSet.state);

		// Conditional input mounted when `agree` became true is auto-bound by bindControls' MutationObserver!
		const promoFill = await page.evaluate(async () => {
			const list = await window.__react.agent.call('control-list', { limit: 100 });
			const promo = list.data.controls.find((c) => c.id === 'promo');
			if (!promo) return { found: false };
			const set = await window.__react.agent.call('control-set', {
				values: [{ id: 'promo', value: 'AFD2026', rev: promo.rev }],
			});
			await new Promise((r) => setTimeout(r, 20));
			return { found: true, set, state: window.__react.getState() };
		});
		assert.equal(promoFill.found, true);
		assert.equal(promoFill.set.success, true);
		assert.equal(promoFill.state.promo, 'AFD2026');

		// Restore puts React's controlled state back too!
		const reactRestore = await page.evaluate(async (undoArgs) => {
			const res = await window.__react.human.call('control-restore', undoArgs);
			await new Promise((r) => setTimeout(r, 20));
			return {
				res,
				state: window.__react.getState(),
				dom: window.__react.getDom(),
			};
		}, reactSet.set.undoArgs);
		assert.equal(reactRestore.res.success, true);
		assert.deepEqual(reactRestore.state, {
			name: 'Ada',
			seats: '1',
			notes: '',
			session: 'morning',
			agree: false,
			plan: 'free',
			promo: 'AFD2026',
		});
		assert.deepEqual(reactRestore.dom, { ...reactRestore.state, promo: '' });

		// Person typing into React controlled input updates state and bumps rev (refusing stale writes).
		const nameRevBeforeHuman = await page.evaluate(async () => {
			const list = await window.__react.agent.call('control-list', { limit: 100 });
			return list.data.controls.find((c) => c.id === 'name').rev;
		});
		await page.locator('#r-name').fill('Human Edit');
		const afterReactHuman = await page.evaluate(
			async (oldRev) => ({
				state: window.__react.getState(),
				stale: await window.__react.agent.call('control-set', {
					values: [{ id: 'name', value: 'Clobber', rev: oldRev }],
				}),
			}),
			nameRevBeforeHuman
		);
		assert.equal(afterReactHuman.state.name, 'Human Edit');
		assert.equal(afterReactHuman.stale.error?.code, 'CONFLICT');
		await page.evaluate(() => window.__react.cleanup());

		// ── Suite 3: bindViewState reads and writes both ways without a feedback loop ──
		await page.evaluate(() => window.setupViewStateBinder());
		const vsResult = await page.evaluate(async () => {
			const initialGet = await window.__viewState.client.call('view-state-get', { id: 'drawer' });
			const setRes = await window.__viewState.client.call('view-state-set', {
				id: 'drawer',
				state: { open: true, tab: 'settings' },
			});
			const afterSetDom = {
				open: window.__viewState.drawer.open,
				tab: window.__viewState.drawer.tab,
				appEvents: window.__viewState.appEvents.length,
				externalChanges: window.__viewState.externalChanges.length,
			};
			// Person toggles the drawer directly -> event updates live reads and externalChanges.
			window.__viewState.drawer.toggleByPerson();
			const afterPersonGet = await window.__viewState.client.call('view-state-get', {
				id: 'drawer',
			});
			const afterPersonCounts = {
				appEvents: window.__viewState.appEvents.length,
				externalChanges: [...window.__viewState.externalChanges],
			};
			const replaceRes = await window.__viewState.client.call('view-state-set', {
				id: 'drawer',
				state: { open: true },
				replace: true,
			});
			const afterReplace = {
				open: window.__viewState.drawer.open,
				tab: window.__viewState.drawer.tab,
			};
			const undoRes = await window.__viewState.client.call(
				replaceRes.undoCommand,
				replaceRes.undoArgs
			);
			const afterUndo = {
				open: window.__viewState.drawer.open,
				tab: window.__viewState.drawer.tab,
			};
			window.__viewState.unbind();
			const afterUnbindHas = window.__viewState.viewState.has('drawer');
			return {
				initialGet,
				setRes,
				afterSetDom,
				afterPersonGet,
				afterPersonCounts,
				replaceRes,
				afterReplace,
				undoRes,
				afterUndo,
				afterUnbindHas,
			};
		});
		assert.deepEqual(vsResult.initialGet.data.state, { open: false, tab: 'info' });
		assert.equal(vsResult.setRes.success, true);
		assert.deepEqual(vsResult.afterSetDom, {
			open: true,
			tab: 'settings',
			appEvents: 1,
			externalChanges: 0,
		});
		assert.deepEqual(vsResult.afterPersonGet.data.state, { open: false, tab: 'settings' });
		assert.equal(vsResult.afterPersonCounts.appEvents, 2);
		assert.deepEqual(vsResult.afterPersonCounts.externalChanges, [
			{ open: false, tab: 'settings' },
		]);
		assert.equal(vsResult.replaceRes.success, true);
		assert.deepEqual(vsResult.afterReplace, { open: true, tab: 'info' });
		assert.equal(vsResult.undoRes.success, true);
		assert.deepEqual(vsResult.afterUndo, { open: false, tab: 'settings' });
		assert.equal(vsResult.afterUnbindHas, false);

		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
});

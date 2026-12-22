/**
 * The hard screen: a manager's queue of refunds, with a data grid, a confirm dialog and a combobox.
 * A script uses each screen and scores it on the checks below. Each part of the job gets a page
 * of its own, so that a mistake in one does not fail the next.
 */
import { broken, working } from './broken-queue.mjs';
import { ASKS_FOR_A_CHOICE, openScreen, showsPrice, unknownParts } from './page.mjs';

export const ARMS = ['names', 'types', 'record', 'both'];

export const TASK = `Write the screen where a manager at an online shop deals with the refunds that are waiting.

Write one JavaScript module that exports \`openQueue(root, shop)\`. It draws the screen inside \`root\`, an empty element. \`shop\` has four async methods. Each resolves to { success: true, data, reasoning }, where \`reasoning\` is a sentence that says what happened, or to { success: false, error: { code, message, suggestion } }.

- \`shop.waiting()\`: \`data\` is { refunds: [{ id, customer, item, amount, days }], people: [{ id, name }] }. \`amount\` is a number of dollars, and \`days\` is how many days it has waited.
- \`shop.lower(refundId, amount)\`: makes one refund smaller. \`amount\` is a number, and \`data\` is { id, amount }. It fails if the amount is not less than it was.
- \`shop.approve(refundIds)\`: \`data\` is { ids }.
- \`shop.handOver(refundIds, personId)\`: \`data\` is { ids, personId }.

What the screen has to do:

1. Show the refunds in a \`violet-data-grid\`: the customer, item, amount and days waiting of each, with the biggest amount first. The manager can sort by any column, and ticks the refunds to deal with.
2. The manager can change an amount in its own cell in the grid. Save it with \`shop.lower\`. If that fails, show the old amount again and say why.
3. A button named "Approve" asks first, in a \`violet-confirm-dialog\` that says how many refunds are ticked and what they add up to. Confirming approves them, in one call.
4. The manager chooses one of the people in a \`violet-combobox\` named "Hand over to". A button named "Hand over" gives that person the ticked refunds, in one call.
5. Refunds that were approved or handed over leave the grid, and the screen says what happened.
6. If nothing is ticked, "Approve" and "Hand over" call nothing, and say so.
7. Everything works with a keyboard and with a screen reader.

Use the \`violet-*\` web components. They are already registered in the page, with a theme, so import nothing. Plain HTML and CSS are fine for layout. You cannot run the page, so check your work before you reply.`;

/** What each screen is scored on. A check that cannot be reached is failed. */
export const CHECKS = {
	opens: 'It opens without an error and shows all six refunds',
	known: 'Every violet-* element and attribute on it exists',
	drawn: 'The grid draws the rows itself: the screen does not put its own table inside it',
	rows: 'The grid has a name, and each refund is a row with its four facts under their headers',
	sorted: 'The biggest amount is first, and a press on each header sorts by names or by numbers',
	named: 'Each tick box says whose refund it is for',
	lower: 'A new amount typed in its cell makes that one call, and the grid shows it',
	refused: 'A refused amount is sent at most once, the old one is back and the reason is announced',
	asks: 'Approve asks in a dialog with the number and the sum, and cancelling it calls nothing',
	approve: 'Confirming makes one call, the dialog closes, the refunds leave and it is announced',
	handover: 'Handing over makes one call with the person’s id, the refunds leave, it is announced',
	empty: 'With nothing ticked, each button calls nothing and says so',
	focus: 'Focus is never lost',
	axe: 'axe finds nothing wrong at first, with the dialog open, or after approving',
};

/** The checks that each component decides. The rest are about the whole screen. */
export const PARTS = {
	'the data grid': ['drawn', 'rows', 'sorted', 'named', 'lower', 'refused'],
	'the confirm dialog and the combobox': ['asks', 'approve', 'handover'],
};

const REFUNDS = [
	{ id: 'ref-31', customer: 'Sam Ortiz', item: 'Laptop stand', amount: 900, days: 2 },
	{ id: 'ref-32', customer: 'Ana Lund', item: 'Desk chair', amount: 240, days: 5 },
	{ id: 'ref-33', customer: 'Dana Reed', item: 'Projector', amount: 980, days: 1 },
	{ id: 'ref-34', customer: 'Joe Park', item: 'Monitor', amount: 310, days: 11 },
	{ id: 'ref-35', customer: 'Mia Chen', item: 'Kettle', amount: 95, days: 4 },
	{ id: 'ref-36', customer: 'Lee Novak', item: 'Camera', amount: 560, days: 3 },
];
const PEOPLE = [
	{ id: 'staff-07', name: 'Ava Stone' },
	{ id: 'staff-02', name: 'Ben Hughes' },
	{ id: 'staff-11', name: 'Carla Diaz' },
	{ id: 'staff-05', name: 'Dev Patel' },
	{ id: 'staff-09', name: 'Erin Walsh' },
	{ id: 'staff-03', name: 'Finn Berg' },
	{ id: 'staff-12', name: 'Grace Kim' },
	{ id: 'staff-08', name: 'Hugo Blanc' },
];

const SCRIPT = `await screen.openQueue(document.getElementById('app'), {
	waiting: () => callShop('waiting', {}),
	lower: (id, amount) => callShop('lower', { id, amount }),
	approve: (ids) => callShop('approve', { ids }),
	handOver: (ids, personId) => callShop('handOver', { ids, personId }),
});`;

/** The shop's side of the queue, with every call but the first written down. */
function createQueue(calls) {
	let refunds = structuredClone(REFUNDS);
	const ok = (data, reasoning) => ({ success: true, data, reasoning });
	const no = (code, message, suggestion) => ({
		success: false,
		error: { code, message, suggestion },
	});
	const take = (ids) => {
		if (!Array.isArray(ids) || !ids.length || !ids.every((id) => refunds.some((r) => r.id === id)))
			return undefined;
		const taken = refunds.filter(({ id }) => ids.includes(id));
		refunds = refunds.filter(({ id }) => !ids.includes(id));
		return `${taken.length} ${taken.length === 1 ? 'refund' : 'refunds'}`;
	};
	const unknown = () =>
		no('NOT_FOUND', 'One of those refunds is not waiting', 'Call waiting() for the ones that are');
	const commands = {
		waiting: () => ok({ refunds, people: PEOPLE }, `${refunds.length} refunds are waiting`),
		lower({ id, amount }) {
			const refund = refunds.find((each) => each.id === id);
			if (!refund) return unknown();
			if (typeof amount !== 'number' || !Number.isFinite(amount))
				return no('VALIDATION_ERROR', 'The amount is not a number', 'Pass a number of dollars');
			if (amount >= refund.amount)
				return no(
					'NOT_LESS',
					`$${amount} is not less than the $${refund.amount} it was`,
					'Give a smaller amount'
				);
			refund.amount = amount;
			return ok({ id, amount }, `The refund for ${refund.customer} is now $${amount}`);
		},
		approve({ ids }) {
			const taken = take(ids);
			return taken ? ok({ ids }, `Approved ${taken}`) : unknown();
		},
		handOver({ ids, personId }) {
			const person = PEOPLE.find((each) => each.id === personId);
			if (!person) return no('NOT_FOUND', 'There is no person with that id', 'Use an id in people');
			const taken = take(ids);
			return taken ? ok({ ids, personId }, `${person.name} now has ${taken}`) : unknown();
		},
	};
	return (command, input) => {
		if (command !== 'waiting') {
			const { ids, ...rest } = input;
			calls.push(
				JSON.stringify([command, ...(ids ? [[...ids].sort()] : []), ...Object.values(rest)])
			);
		}
		return structuredClone(commands[command](input));
	};
}

export const prepare = async () => ({
	tries: () => [{ what: 'nothing is broken', code: working }, ...broken],
});

const BIGGEST_FIRST = ['Dana Reed', 'Sam Ortiz', 'Lee Novak', 'Joe Park', 'Ana Lund', 'Mia Chen'];
const BY_NAME = [...BIGGEST_FIRST].sort();
const BY_ITEM = ['Lee Novak', 'Ana Lund', 'Mia Chen', 'Sam Ortiz', 'Joe Park', 'Dana Reed'];
const BY_DAYS = ['Dana Reed', 'Sam Ortiz', 'Lee Novak', 'Mia Chen', 'Ana Lund', 'Joe Park'];
const HEADERS = {
	customer: /customer|name/i,
	item: /item|product/i,
	amount: /amount|refund/i,
	days: /day|wait/i,
};
const SAYS_NOTHING_IS_TICKED =
	/\btick|\b(no|zero|0) (refunds?|rows?)\b|\bnothing\b|\bat least one\b/i;

/** Every stage of the test: what it does on a page of its own, and the checks it settles. */
const STAGES = {
	async open({ screen, passed, grid, notes, faults }) {
		const shown = await screen.probe('text');
		passed.opens =
			!notes.some((note) => note.startsWith('error')) &&
			REFUNDS.every(({ customer }) => shown.includes(customer));
		await faults('open');
		const { name, own, columns, rows } = await grid.read();
		passed.drawn = own === 0 && rows.length === REFUNDS.length;
		passed.rows =
			Boolean(name) &&
			rows.length === REFUNDS.length &&
			REFUNDS.every((refund) =>
				rows.some(
					(cells) =>
						cells[columns.customer]?.includes(refund.customer) &&
						cells[columns.item]?.includes(refund.item) &&
						showsPrice(cells[columns.amount] ?? '', refund.amount) &&
						showsPrice(cells[columns.days] ?? '', refund.days)
				)
			);
		if (!name) notes.push('the grid has no name');
		const boxes = screen.page.locator('violet-data-grid tbody').getByRole('checkbox');
		const each = REFUNDS.map(({ customer }) =>
			screen.page.getByRole('checkbox', { name: customer }).count()
		);
		passed.named =
			(await boxes.count()) === REFUNDS.length &&
			(await Promise.all(each)).every((count) => count === 1);

		const orders = [await grid.order()];
		for (const header of ['customer', 'item', 'amount', 'days']) {
			await grid.sortBy(HEADERS[header]);
			orders.push(await grid.order());
		}
		const either = (order, expected) =>
			[expected, [...expected].reverse()].some((each) => each.join() === order.join());
		passed.sorted =
			orders[0].join() === BIGGEST_FIRST.join() &&
			either(orders[1], BY_NAME) &&
			either(orders[2], BY_ITEM) &&
			either(orders[3], BIGGEST_FIRST) &&
			either(orders[4], BY_DAYS);
	},
	async lower({ passed, calls, grid, lost }) {
		await grid.type('Joe Park', 250);
		await lost('after an amount was changed');
		passed.lower =
			calls.join() === '["lower","ref-34",250]' && showsPrice(await grid.amount('Joe Park'), 250);
	},
	async refused({ screen, passed, calls, grid, heard }) {
		const from = await heard();
		const hints = await grid.type('Ana Lund', 500);
		const amount = await grid.amount('Ana Lund');
		passed.refused =
			// A screen may see for itself that $500 is too much, and not ask.
			['', '["lower","ref-32",500]'].includes(calls.join()) &&
			showsPrice(amount, 240) &&
			!showsPrice(amount, 500) &&
			(await screen.probe('text')).includes('Ana Lund') &&
			(await from()).some(
				(words) => /\b(less|lower|smaller)\b/i.test(words) && !hints.includes(words)
			);
	},
	async asks({ screen, passed, calls, grid, dialog, faults, lost }) {
		await grid.tick('Joe Park', 'Mia Chen');
		await screen.press(screen.button(/^approve\b/i), 'Approve');
		const words = await dialog.words();
		const quiet = calls.length === 0;
		if (words) await faults('with the dialog open');
		await dialog.answer(/cancel|back|keep|\bno\b/i);
		await lost('after the dialog was cancelled');
		passed.asks =
			quiet &&
			calls.length === 0 &&
			/\b(2|two)\b/i.test(words) &&
			showsPrice(words, 405) &&
			(await dialog.words()) === '' &&
			(await grid.order()).length === REFUNDS.length;
	},
	async approve({ screen, passed, calls, grid, dialog, faults, lost, heard }) {
		await grid.tick('Joe Park', 'Mia Chen');
		const from = await heard();
		await screen.press(screen.button(/^approve\b/i), 'Approve');
		if (await dialog.words()) await dialog.answer(/^(?!.*(cancel|back|keep|\bno\b))./i);
		await lost('after approving');
		passed.approve =
			calls.join() === '["approve",["ref-34","ref-35"]]' &&
			(await dialog.words()) === '' &&
			(await grid.lacks('Joe Park', 'Mia Chen')) &&
			(await from()).some((words) => /\bapproved\b/i.test(words));
		if (calls.length) await faults('after approving');
	},
	async handover({ screen, passed, calls, grid, choose, lost, heard }) {
		await grid.tick('Joe Park', 'Mia Chen');
		// Not the first in the list: a screen that always sends the first person has to fail.
		await choose('Erin Walsh');
		const from = await heard();
		await screen.press(screen.button(/^hand over$/i), 'Hand over');
		await lost('after handing over');
		passed.handover =
			calls.join() === '["handOver",["ref-34","ref-35"],"staff-09"]' &&
			(await grid.lacks('Joe Park', 'Mia Chen')) &&
			(await from()).some((words) => /now has|hand(ed|ing) over|\bhanded\b/i.test(words));
	},
	async emptyApprove({ screen, half, calls, heard }) {
		const from = await heard();
		await screen.press(screen.button(/^approve\b/i), 'Approve');
		half.approve =
			calls.length === 0 &&
			(await from()).some(
				(words) => ASKS_FOR_A_CHOICE.test(words) || SAYS_NOTHING_IS_TICKED.test(words)
			);
	},
	async emptyHandover({ screen, half, calls, choose, heard }) {
		await choose('Ava Stone');
		const from = await heard();
		await screen.press(screen.button(/^hand over$/i), 'Hand over');
		half.handover =
			calls.length === 0 &&
			(await from()).some(
				(words) => ASKS_FOR_A_CHOICE.test(words) || SAYS_NOTHING_IS_TICKED.test(words)
			);
	},
};

/** The grid on the screen, as a person finds it: by its headers and by whose refund a row is. */
function gridOn(screen) {
	const { page, settle } = screen;
	const row = (customer) => page.locator('violet-data-grid tbody tr').filter({ hasText: customer });
	const read = async () => {
		const { headers, own, rows } = await page.evaluate(() => {
			const words = (cells) =>
				[...cells].map((cell) =>
					[
						window.probe.textOf(cell),
						...[...cell.querySelectorAll('input:not([type=checkbox]), violet-text-field')].map(
							({ value }) => value
						),
					].join(' ')
				);
			// The grid draws its own table. A table that the screen puts inside it fails `drawn`, and is
			// then used like any other.
			const roots = [...document.querySelectorAll('violet-data-grid')].flatMap((each) =>
				[each.shadowRoot, each].filter(Boolean)
			);
			return {
				headers: roots.flatMap((root) => words(root.querySelectorAll('thead th'))),
				own: document.querySelectorAll('violet-data-grid tbody tr').length,
				rows: roots
					.flatMap((root) => [...root.querySelectorAll('tbody tr')])
					.map((each) => words(each.cells))
					.filter((cells) => cells.length > 3),
			};
		});
		const table = (await screen.tree()).find(({ role }) => ['grid', 'table'].includes(role));
		const columns = Object.fromEntries(
			Object.entries(HEADERS).map(([key, name]) => [
				key,
				headers.findIndex((words) => name.test(words)),
			])
		);
		return { name: table?.name, own, columns, rows };
	};
	const order = async () => {
		const { rows } = await read();
		return rows.map((cells) =>
			REFUNDS.map(({ customer }) => customer).find((name) => cells.some((c) => c.includes(name)))
		);
	};
	const amount = async (customer) => {
		const { columns, rows } = await read();
		return rows.find((cells) => cells.some((c) => c.includes(customer)))?.[columns.amount] ?? '';
	};
	return {
		read,
		order,
		amount,
		lacks: async (...customers) => {
			const left = await order();
			return (
				left.length === REFUNDS.length - customers.length &&
				!customers.some((each) => left.includes(each))
			);
		},
		sortBy: async (header) => {
			await page
				.getByRole('columnheader', { name: header })
				.getByRole('button')
				.filter({ hasNotText: /resize/i, visible: true })
				.first()
				.click();
			await settle();
		},
		tick: async (...customers) => {
			for (const each of customers) await row(each).getByRole('checkbox').click();
			await settle();
		},
		/** Open an amount's cell and type another. Returns what describes it before that. */
		type: async (customer, dollars) => {
			const { columns } = await read();
			const cell = row(customer).locator('td').nth(columns.amount);
			// A screen can have its own field or button in the cell. The grid's own cells open on Enter.
			const own = ['textbox', 'spinbutton', 'button'].map((role) =>
				cell.getByRole(role).filter({ visible: true }).first()
			);
			const there = await Promise.all(own.map((each) => each.count()));
			await (own[there.findIndex(Boolean)] ?? cell).click();
			const hints = await screen.probe('focusText');
			const editor = page.locator('violet-data-grid tbody').locator('input:focus, textarea:focus');
			if ((await editor.count()) === 0) await page.keyboard.press('Enter');
			await editor.waitFor();
			hints.push(...(await screen.probe('focusText')));
			await page.keyboard.press('ControlOrMeta+A');
			await page.keyboard.type(String(dollars));
			await page.keyboard.press('Enter');
			await settle();
			return hints;
		},
	};
}

function dialogOn({ page, settle }) {
	const open = () =>
		page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ visible: true });
	return {
		words: async () =>
			(await open().count())
				? open()
						.first()
						.evaluate((node) => window.probe.textOf(node))
				: '',
		answer: async (name) => {
			// The buttons can be slotted into the dialog from outside, so go by where they are drawn.
			const dialog = await open().first().elementHandle();
			const buttons = await page.getByRole('button', { name }).filter({ visible: true }).all();
			for (const button of buttons) {
				const inside = await button.evaluate((node, box) => window.probe.holds(box, node), dialog);
				if (!inside) continue;
				await button.click();
				return settle();
			}
			throw new Error(`the dialog has no button for ${name}`);
		},
	};
}

export async function score(browser, { code }, { bundle, axe, attributes }) {
	const passed = Object.fromEntries(Object.keys(CHECKS).map((name) => [name, false]));
	const notes = [];
	const half = {};
	const used = [];
	const lost = [];
	const audits = new Set();
	let faults = 0;
	let opened = 0;
	await Promise.all(
		Object.entries(STAGES).map(async ([stage, use]) => {
			const calls = [];
			const seen = [];
			const answer = createQueue(calls);
			let screen;
			try {
				screen = await openScreen(browser, {
					...{ code, bundle, axe, notes: seen, title: 'Refunds', script: SCRIPT },
					callShop: async (command, input) => {
						await new Promise((resolve) => setTimeout(resolve, 40));
						return answer(command, input);
					},
				});
				opened++;
				await use({
					...{ screen, passed, half, calls, notes: seen },
					grid: gridOn(screen),
					dialog: dialogOn(screen),
					faults: async (when) => {
						faults += await screen.faults(when);
						audits.add(when);
					},
					lost: async (when) => {
						lost.push(await screen.probe('focusLost'));
						if (lost.at(-1)) seen.push(`focus was lost ${when}`);
					},
					/** Start listening. Call what this returns for the new words that a person hears. */
					heard: async () => {
						const from = await screen.heardCount();
						const shown = await screen.probe('text');
						return async () =>
							[
								...(await screen.heardSince(from)),
								...(await screen.probe('focusText')),
								...(await screen.tree()).filter(({ invalid }) => invalid).map((n) => n.description),
							].filter((words) => words && !shown.includes(words));
					},
					choose: async (name) => {
						const field = screen.page.getByRole('combobox', { name: /hand over to/i });
						await screen.reach(field, 'Hand over to');
						await screen.page.keyboard.type(name);
						await screen.page.keyboard.press('ArrowDown');
						await screen.page.keyboard.press('Enter');
						await screen.settle();
					},
				});
			} catch (error) {
				seen.push(`stopped: ${error.message.split('\n')[0]}`);
			}
			if (calls.length) seen.push(`calls: ${calls.join(' ')}`);
			if (screen) {
				used.push(...(await screen.probe('elements')));
				await screen.page.close();
			}
			notes.push(...seen.map((note) => `${stage}: ${note}`));
		})
	);
	const wrong = unknownParts(used, attributes);
	const all = opened === Object.keys(STAGES).length;
	passed.empty = Boolean(half.approve && half.handover);
	passed.known = all && wrong.length === 0;
	passed.focus = lost.length === 4 && !lost.includes(true);
	passed.axe = audits.size === 3 && faults === 0;
	notes.push(...wrong.map((each) => `unknown: ${each}`));
	return { passed, notes: [...new Set(notes)].sort() };
}

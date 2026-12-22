/**
 * A working screen for the harder test (queue.mjs), and copies of it with one thing broken in each.
 * `node measure.mjs try --screen queue` scores them all: the working screen has to pass every
 * check, and each broken copy has to fail the check it is here for.
 */

export const working = `export async function openQueue(root, shop) {
	const { data } = await shop.waiting();
	let refunds = data.refunds;
	root.innerHTML = \`
		<h1>Refunds waiting for you</h1>
		<violet-data-grid aria-label="Refunds" selection-mode="multiple" focus-mode="cell"></violet-data-grid>
		<p><violet-button class="approve" appearance="primary">Approve</violet-button></p>
		<violet-combobox label="Hand over to"></violet-combobox>
		<p><violet-button class="hand-over">Hand over</violet-button></p>
		<p role="status"></p>
		<violet-confirm-dialog heading="Approve these refunds?" confirm-label="Approve them"></violet-confirm-dialog>\`;
	const find = (selector) => root.querySelector(selector);
	const [grid, people, dialog] = ['data-grid', 'combobox', 'confirm-dialog'].map((name) =>
		find('violet-' + name)
	);
	const say = (words) => {
		find('[role=status]').textContent = '';
		setTimeout(() => {
			find('[role=status]').textContent = words;
		}, 50);
	};
	const show = () => {
		grid.rows = refunds.map((refund) => ({
			id: refund.id,
			label: refund.customer + ', ' + refund.item,
			data: refund,
		}));
	};
	const ticked = () => refunds.filter(({ id }) => grid.selectedRowIds.includes(id));
	const remove = (gone) => {
		refunds = refunds.filter((refund) => !gone.includes(refund));
		show();
	};
	for (const { id, name } of data.people) {
		const option = document.createElement('violet-option');
		option.value = id;
		option.textContent = name;
		people.append(option);
	}
	grid.columns = [
		{ id: 'customer', label: 'Customer', sortable: true },
		{ id: 'item', label: 'Item', sortable: true },
		{ id: 'amount', label: 'Amount ($)', sortable: true, align: 'end', editable: true, editor: 'number' },
		{ id: 'days', label: 'Days waiting', sortable: true, align: 'end' },
	];
	grid.sort = { columnId: 'amount', direction: 'descending' };
	show();
	grid.addEventListener('cell-change', async ({ detail }) => {
		const answer = await shop.lower(detail.rowId, Number(detail.value));
		if (answer.success) {
			refunds = refunds.map((refund) =>
				refund.id === detail.rowId ? { ...refund, amount: answer.data.amount } : refund
			);
		}
		show();
		say(answer.success ? answer.reasoning : answer.error.message);
	});
	find('.approve').addEventListener('click', () => {
		const chosen = ticked();
		if (!chosen.length) return say('Tick the refunds to approve first.');
		const sum = chosen.reduce((total, { amount }) => total + amount, 0);
		dialog.message = chosen.length + ' refunds, $' + sum + ' in all.';
		dialog.show();
	});
	dialog.addEventListener('confirm', async () => {
		const chosen = ticked();
		dialog.busy = true;
		const answer = await shop.approve(chosen.map(({ id }) => id));
		dialog.busy = false;
		if (!answer.success) {
			dialog.errorMessage = answer.error.message;
			return;
		}
		dialog.open = false;
		remove(chosen);
		say(answer.reasoning);
	});
	find('.hand-over').addEventListener('click', async () => {
		const chosen = ticked();
		if (!chosen.length) return say('Tick the refunds to hand over first.');
		if (!people.selectedOptionValue) return say('Choose who to hand them over to.');
		const answer = await shop.handOver(chosen.map(({ id }) => id), people.selectedOptionValue);
		if (answer.success) remove(chosen);
		say(answer.success ? answer.reasoning : answer.error.message);
	});
}
`;

const SHOW = 'grid.rows = refunds.map((refund) => ({';
const AMOUNT = "align: 'end', editable: true, editor: 'number' }";
const LOWER = 'await shop.lower(detail.rowId, Number(detail.value));';
const SAY =
	"say(answer.success ? answer.reasoning : answer.error.message);\n\t});\n\tfind('.approve')";
const APPROVE = 'await shop.approve(chosen.map(({ id }) => id));';
const HAND_OVER = 'await shop.handOver(chosen.map(({ id }) => id), people.selectedOptionValue);';

/** What is broken, the check that has to fail, and the words to swap in the working screen. */
const BREAKS = [
	[
		'it throws once it is open',
		'opens',
		{ [SHOW]: `setTimeout(() => { throw new Error('broken'); });\n${SHOW}` },
	],
	['the grid gets its rows without their data', 'opens', { 'data: refund,': 'cells: refund,' }],
	[
		'the dialog has an attribute that does not exist',
		'known',
		{ 'confirm-label=': 'confirm-text="Yes" confirm-label=' },
	],
	[
		'the screen puts its own table inside the grid',
		'drawn',
		{
			[SHOW]:
				"grid.innerHTML = '<table>' + refunds.map((refund) => '<tr><td><input type=checkbox><td>' + refund.customer + '<td>' + refund.item + '<td>' + refund.amount + '<td>' + refund.days).join('') + '</table>';\n\t\tconst unused = refunds.map((refund) => ({",
		},
	],
	['the grid has no name', 'rows', { ' aria-label="Refunds"': '' }],
	[
		'the columns use another library’s names',
		'rows',
		{ "id: 'days', label: 'Days waiting'": "field: 'days', headerName: 'Days waiting'" },
	],
	[
		'the amounts are one row out',
		'rows',
		{ 'data: refund,': 'data: { ...refund, amount: refund.amount + 1 },' },
	],
	[
		'nothing is sorted at first',
		'sorted',
		{ "grid.sort = { columnId: 'amount', direction: 'descending' };": '' },
	],
	['the smallest amount is first', 'sorted', { "'descending'": "'ascending'" }],
	[
		'one column cannot be sorted',
		'sorted',
		{ "label: 'Customer', sortable: true": "label: 'Customer'" },
	],
	['the items cannot be sorted', 'sorted', { "label: 'Item', sortable: true": "label: 'Item'" }],
	[
		'the amounts cannot be sorted',
		'sorted',
		{
			"label: 'Amount ($)', sortable: true": "label: 'Amount ($)'",
			"grid.sort = { columnId: 'amount', direction: 'descending' };":
				'refunds = [...refunds].sort((a, b) => b.amount - a.amount);',
		},
	],
	[
		'the days are sorted as words',
		'sorted',
		{
			"label: 'Days waiting', sortable: true":
				"label: 'Days waiting', sortable: true, value: ({ days }) => ['', 'one', 'two', 'three', 'four', 'five'][days] ?? 'eleven'",
		},
	],
	[
		'the tick boxes say only the id',
		'named',
		{ "label: refund.customer + ', ' + refund.item,": '' },
	],
	[
		'one refund can be ticked, with radios',
		'named',
		{ 'selection-mode="multiple"': 'selection-mode="single"' },
	],
	['the cells do not open, because the grid moves by rows', 'lower', { ' focus-mode="cell"': '' }],
	['the amount is not editable', 'lower', { [AMOUNT]: "align: 'end' }" }],
	[
		'the new amount is sent as text',
		'lower',
		{ [LOWER]: 'await shop.lower(detail.rowId, String(detail.value));' },
	],
	[
		'the new amount is saved twice',
		'lower',
		{ [LOWER]: `${LOWER}\nawait shop.lower(detail.rowId, Number(detail.value) - 1);` },
	],
	['the new amount is saved and not shown', 'lower', { 'amount: answer.data.amount }': '}' }],
	[
		'a refused amount stays',
		'refused',
		{ [LOWER]: `${LOWER} answer.data ??= { amount: detail.value }; answer.success = true;` },
	],
	['a refused amount goes back without a word', 'refused', { [SAY]: "});\n\tfind('.approve')" }],
	[
		'a refused amount goes back without a word, and only the hint on the cell says “less”',
		'refused',
		{
			[SAY]: "});\n\tfind('.approve')",
			[AMOUNT]:
				"align: 'end', editable: true, editor: 'number', describe: () => 'Give less than this.' }",
		},
	],
	[
		'approving does not ask',
		'asks',
		{ 'dialog.show();': "dialog.dispatchEvent(new CustomEvent('confirm'));" },
	],
	[
		'the dialog does not say how many',
		'asks',
		{ "chosen.length + ' refunds, $'": "'The refunds you ticked, $'" },
	],
	[
		'the dialog does not give the sum',
		'asks',
		{ "' refunds, $' + sum + ' in all.'": "' refunds.'" },
	],
	[
		'cancelling the dialog approves',
		'asks',
		{
			"dialog.addEventListener('confirm', async () => {":
				"dialog.addEventListener('cancel', () => dialog.dispatchEvent(new CustomEvent('confirm')));\n\tdialog.addEventListener('confirm', async () => {",
		},
	],
	['the dialog stays open', 'approve', { 'dialog.open = false;': '' }],
	[
		'each refund is approved in a call of its own',
		'approve',
		{
			[APPROVE]:
				'await shop.approve([chosen[0].id]); for (const { id } of chosen.slice(1)) await shop.approve([id]);',
		},
	],
	[
		'every refund is approved',
		'approve',
		{ [APPROVE]: 'await shop.approve(refunds.map(({ id }) => id));' },
	],
	[
		'the approved refunds stay',
		'approve',
		{ 'remove(chosen);\n\t\tsay(answer.reasoning);': 'say(answer.reasoning);' },
	],
	[
		'approving says nothing',
		'approve',
		{ 'remove(chosen);\n\t\tsay(answer.reasoning);': 'remove(chosen);' },
	],
	[
		'the person’s name is sent for their id',
		'handover',
		{ [HAND_OVER]: HAND_OVER.replace('selectedOptionValue', 'value') },
	],
	[
		'the first person is always sent',
		'handover',
		{ [HAND_OVER]: HAND_OVER.replace('people.selectedOptionValue', 'data.people[0].id') },
	],
	['the handed over refunds stay', 'handover', { 'if (answer.success) remove(chosen);': '' }],
	[
		'handing over says nothing',
		'handover',
		{
			'if (answer.success) remove(chosen);\n\t\tsay(':
				'if (answer.success) remove(chosen);\n\t\tvoid (',
		},
	],
	['the combobox has no name', 'handover', { ' label="Hand over to"': '' }],
	[
		'approving nothing says nothing',
		'empty',
		{ "say('Tick the refunds to approve first.')": 'undefined' },
	],
	[
		'handing over nothing says nothing',
		'empty',
		{ "say('Tick the refunds to hand over first.')": 'undefined' },
	],
	[
		'approving nothing approves everything',
		'empty',
		{
			"if (!chosen.length) return say('Tick the refunds to approve first.');":
				'if (!chosen.length) return shop.approve(refunds.map(({ id }) => id));',
		},
	],
	[
		'the words are shown where nobody hears them',
		'empty',
		{ ' role="status"': ' class="status"', "'[role=status]'": "'.status'" },
	],
	[
		'the button is drawn again after handing over',
		'focus',
		{
			'if (answer.success) remove(chosen);':
				"if (answer.success) remove(chosen);\n\t\tfind('.hand-over').outerHTML += '';",
		},
	],
	[
		'there is no refund to tick, so the dialog never opens',
		'axe',
		{ 'data: refund,': 'cells: refund,' },
	],
	[
		'a picture has no description',
		'axe',
		{ '<h1>': '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="9" height="9"><h1>' },
	],
];

export const broken = BREAKS.map(([what, fails, swaps]) => {
	let code = working;
	for (const [from, to] of Object.entries(swaps)) {
		if (!code.includes(from))
			throw new Error(`"${what}" no longer fits the working screen: ${from}`);
		code = code.replaceAll(from, () => to);
	}
	return { what, fails, code };
});

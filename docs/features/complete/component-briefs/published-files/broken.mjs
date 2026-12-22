/**
 * afd.dev's own refund screen (site/js/refund-desk.js) in the shape the test asks for, and copies
 * of it with one thing broken in each. `node measure.mjs try` scores them all: the working screen
 * has to pass every check, and each broken copy has to fail the check it is here for.
 */

const OPEN = `
export async function openRefund(root, shop) {
	const style = document.createElement('style');
	style.textContent = DESK_CSS;
	document.head.append(style);
	const commands = {
		'order-find': () => shop.find(),
		'refund-create': ({ orderId }) => shop.refund(orderId),
		'refund-cancel': ({ id }) => shop.cancel(id),
	};
	await openDesk(root, (command, input) => commands[command](input));
	/* opened */
}`;

export const working = (desk) => desk + OPEN;

const LIKELY = 'Most likely.';
const PRICE = '$${order.price}';
const ALSO = '`${text(reason)}.`';
const REFUND = '<violet-button>Refund</violet-button>';
const ERROR = "group.errorText = 'Choose the pair that broke.';\n\t\t\t\tgroup.invalid = true;";
const NOTICE = '<violet-undo-notice undo-label="Cancel the refund"></violet-undo-notice>';
const HEADING = 'notice.heading = `${result.reasoning}.`;';

/** What is broken, the check that has to fail, and the words to swap in the working screen. */
const BREAKS = [
	[
		'it throws once it is open',
		'opens',
		{ '/* opened */': "setTimeout(() => { throw new Error('broken'); });" },
	],
	[
		'a notice shown later has an attribute that does not exist',
		'known',
		{ [NOTICE]: NOTICE.replace(' ', ' variant="plain" ') },
	],
	['the group has no name', 'choice', { 'label="Which headphones?" name="order"': 'name="order"' }],
	[
		'the likelier pair is already chosen',
		'choice',
		{ '/* opened */': "root.querySelector('violet-radio-group').value = 'ord-1042';" },
	],
	['the prices have more digits', 'opens', { [PRICE]: '$1,${order.price}' }],
	['each pair has the other one’s price', 'choice', { [PRICE]: '$${275 - order.price}' }],
	[
		'only another group has a name',
		'choice',
		{
			'label="Which headphones?" name="order"': 'name="order"',
			'<p class="said"':
				'<div role="group" aria-label="Which headphones?"><i>.</i></div><p class="said"',
		},
	],
	['the likelier pair is called less likely', 'likely', { [LIKELY]: 'Less likely.' }],
	['the screen says that neither is likely', 'likely', { [LIKELY]: 'There is no likely match.' }],
	[
		'the other pair is called most likely',
		'likely',
		{ [LIKELY]: '', [ALSO]: '`Most likely. ${text(reason)}.`' },
	],
	[
		'only a hidden word says which is likelier',
		'likely',
		{ "<b${part('confidence')}>": '<b aria-hidden="true">' },
	],
	[
		'refunding nothing marks the group and says nothing',
		'empty',
		{ [ERROR]: "group.setAttribute('aria-invalid', 'true');" },
	],
	[
		'refunding nothing says that a pair was chosen',
		'empty',
		{ 'Choose the pair that broke.': 'You have already chosen one.' },
	],
	[
		'refunding nothing changes a word somewhere else',
		'empty',
		{
			[ERROR]:
				"group.setAttribute('aria-invalid', 'true'); root.querySelector('.from b').textContent = 'Dana';",
		},
	],
	[
		'refunding nothing shows words nobody hears',
		'empty',
		{ [ERROR]: "root.querySelector('.from p').textContent = 'Choose the pair that broke.';" },
	],
	[
		'with nothing chosen it refunds the likelier pair',
		'empty',
		{ [ERROR]: "refund(act, 'ord-1042');" },
	],
	[
		'Tab does not reach Refund',
		'refund',
		{
			[REFUND]: '<button tabindex="-1">Refund</button>',
			"act.querySelector('violet-button')": "act.querySelector('button')",
		},
	],
	[
		'Tab does not reach the choices after an error',
		'refund',
		{ [ERROR]: `${ERROR} group.tabIndex = -1;` },
	],
	[
		'the refund does not say what it is for',
		'refund',
		{ [HEADING]: "notice.heading = 'Refunding $35.';" },
	],
	[
		'the refund does not say how long it takes',
		'refund',
		{ 'notice.message = `${result.warnings[0].message}.`;': '' },
	],
	[
		'the refund is not announced',
		'heard',
		{
			[NOTICE]:
				'<p>${result.reasoning}. ${result.warnings[0].message}.</p><button>Cancel it</button>',
			"put(act, '": 'put(act, `',
			"');\n\t\tconst notice = act.firstElementChild;":
				'`);\n\t\tconst notice = act.lastElementChild;',
			"notice.addEventListener('undo'": "notice.addEventListener('click'",
			"focusOn(notice.shadowRoot.querySelector('violet-button'));": 'focusOn(notice);',
		},
	],
	[
		'cancelling goes back without saying so',
		'cancel',
		{ 'choose(`${undone.reasoning}.`)': "choose('Choose again.')" },
	],
	[
		'focus is lost after cancelling',
		'focus',
		{ "if (said) focusOn(act.querySelector('violet-radio'));": '' },
	],
	[
		'a picture has no description',
		'axe',
		{
			'<b>Dana Reed</b>':
				'<b>Dana Reed</b><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="9" height="9">',
		},
	],
];

export const broken = (desk) =>
	BREAKS.map(([what, fails, swaps]) => {
		let code = working(desk);
		for (const [from, to] of Object.entries(swaps)) {
			if (!code.includes(from)) throw new Error(`"${what}" no longer fits refund-desk.js: ${from}`);
			code = code.replace(from, () => to);
		}
		return { what, fails, code };
	});

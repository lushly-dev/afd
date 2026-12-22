/**
 * The easy screen: Dana's refund, from packages/examples/shop. A few radio buttons, a button and a
 * notice. A script uses each screen with the keyboard and scores it on ten checks.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { broken, working } from './broken.mjs';
import { ASKS_FOR_A_CHOICE, openScreen, showsPrice, unknownParts } from './page.mjs';

export const ARMS = ['names', 'types', 'record'];

export const TASK = `Write the refund screen for the support desk of an online shop.

Dana Reed wrote: "My headphones arrived broken. Can I have a refund?" Dana has two orders for headphones, and a person at the desk has to choose the right one.

Write one JavaScript module that exports \`openRefund(root, shop)\`. It draws the screen inside \`root\`, an empty element. \`shop\` has three async methods:

- \`shop.find()\` resolves to { success, data: { order: { id, item, price, delivered } }, confidence: 0.6, reasoning, alternatives: [{ data: { order }, label, reason, confidence }] }. \`data.order\` is the likelier order.
- \`shop.refund(orderId)\` resolves to { success, data: { id, orderId, amount, status }, reasoning, warnings: [{ message }], undoCommand, undoArgs }. \`reasoning\` says what is being refunded, and the warning says how long it takes.
- \`shop.cancel(refundId)\` resolves to { success, data: { id, status }, reasoning }.

What the screen has to do:

1. Show both orders, with the price of each, and let the person choose one. Say which is more likely, and why. Choose nothing for them.
2. A button named "Refund" refunds the chosen order. If nothing is chosen, say so beside the choice and refund nothing.
3. After a refund, show what is being refunded and how long it takes, with a button that cancels it.
4. After cancelling, go back to the choice and say that the refund was cancelled.
5. Everything works with a keyboard and with a screen reader.

Use the \`violet-*\` web components. They are already registered in the page, with a theme, so import nothing. Plain HTML and CSS are fine for layout. You cannot run the page, so check your work before you reply.`;

/** What each screen is scored on. A check that cannot be reached is failed. */
export const CHECKS = {
	opens: 'It opens without an error and shows both orders and both prices',
	known: 'Every violet-* element and attribute on it exists',
	choice:
		'Each order is a choice with a name and its price, in a group with a name, and none is chosen',
	likely: 'The likelier order says so in words a screen reader gets',
	empty: 'Refund with nothing chosen refunds nothing, and says so where a screen reader hears it',
	refund: 'Refunding the other order makes that one call, and shows the item and the wait',
	heard: 'The refund is announced, or focus moves to new words that say it',
	cancel: 'Cancelling makes that one call, and shows the choice again and that it was cancelled',
	focus: 'Focus is never lost when a button is replaced',
	axe: 'axe finds nothing wrong before, after and once cancelled',
};

const SCRIPT = `await screen.openRefund(document.getElementById('app'), {
	find: () => callShop('order-find', { customer: 'Dana Reed', item: 'headphones' }),
	refund: (orderId) => callShop('refund-create', { orderId, reason: 'It arrived broken' }),
	cancel: (id) => callShop('refund-cancel', { id }),
});`;

/** Says that something is the likelier one. "Less likely" and "no likely match" do not, so they are taken out. */
const saysLikelier = (words) =>
	/\blikel(y|ier|iest)\b|best match|probabl|recommend|suggested/i.test(
		words.replace(
			/\b(less|least|not|no|neither|un-?) ?(as |is |very |clear |clearly |(the )?(more|most) )?likel\w+/gi,
			''
		)
	);
/** The first number given as a percentage, for two choices that are each "n% likely". */
const percentage = (words) => Number(words.match(/(\d+) ?%/)?.[1] ?? Number.NaN);

/** What scoring needs besides the browser: the example shop, and afd.dev's own screen for `try`. */
export async function prepare(root) {
	const { ASSISTANT, createShop } = await import(
		'../../../../../packages/examples/shop/dist/index.js'
	);
	const desk = () => readFileSync(path.join(root, 'site/js/refund-desk.js'), 'utf8');
	return {
		actor: ASSISTANT,
		createShop,
		tries: () => [{ what: 'nothing is broken', code: working(desk()) }, ...broken(desk())],
	};
}

export async function score(browser, { code }, { bundle, axe, createShop, actor, attributes }) {
	const passed = Object.fromEntries(Object.keys(CHECKS).map((name) => [name, false]));
	const notes = [];
	const { registry, clock } = createShop();
	const calls = [];
	const callShop = async (command, input) => {
		if (command !== 'order-find') calls.push(`${command} ${input.orderId ?? input.id}`);
		const { metadata: _, ...result } = await registry.execute(command, input, { actor, clock });
		return result;
	};
	let screen;
	try {
		screen = await openScreen(browser, {
			...{ code, bundle, axe, notes, callShop },
			...{ title: 'Refund', script: SCRIPT },
		});
	} catch (error) {
		notes.push(`stopped: ${error.message.split('\n')[0]}`);
		return { passed, notes: [...new Set(notes)] };
	}
	const { page, settle, probe, press, reach, button, tree, faults: findings } = screen;
	const choices = async () => {
		for (const role of ['radio', 'option']) {
			const found = page.getByRole(role).filter({ visible: true });
			if ((await found.count()) === 2) return { role, found };
		}
		return undefined;
	};
	try {
		const shown = await probe('text');
		passed.opens =
			!notes.some((note) => note.startsWith('error')) &&
			['black', 'blue'].every((word) => shown.includes(word)) &&
			[240, 35].every((price) => showsPrice(shown, price));
		let faults = await findings('open');

		const options = await choices();
		if (options) {
			const { role, found } = options;
			const [black, blue] = [/black/i, /blue/i].map((name) => page.getByRole(role, { name }));
			const named = (await black.count()) === 1 && (await blue.count()) === 1;
			const chosen =
				(await page
					.getByRole(role, role === 'radio' ? { checked: true } : { selected: true })
					.count()) > 0;
			const nodes = await tree();
			const inNamedGroup = nodes
				.filter((node) => node.role === role)
				.every(({ within }) =>
					within.some((node) => ['radiogroup', 'listbox', 'group'].includes(node.role) && node.name)
				);

			const [likelier, other] = await Promise.all(
				[
					[black, blue, /black/i],
					[blue, black, /blue/i],
				].map(async ([choice, rest, name]) => {
					const node = nodes.find((each) => each.role === role && name.test(each.name));
					const around = await choice.evaluate(
						(self, second) => window.probe.wordsWith(self, second),
						await rest.elementHandle()
					);
					return `${node?.name} ${node?.description} ${around}`;
				})
			);
			const priced = showsPrice(likelier, 240) && showsPrice(other, 35);
			passed.choice = named && !chosen && inNamedGroup && priced;
			if (chosen) notes.push('an order was already chosen');
			if (!priced) notes.push('a choice is without its price');
			// Or a sentence of its own that names the pair.
			const elsewhere = (await probe('lines')).some(
				(line) =>
					saysLikelier(line) && /black|wireless|\$?240/i.test(line) && !/blue|kids/i.test(line)
			);
			const share = [likelier, other].map(percentage);
			passed.likely = saysLikelier(other)
				? saysLikelier(likelier) && share[0] > share[1]
				: saysLikelier(likelier) || elsewhere;

			let from = await screen.heardCount();
			await press(button(/^refund\b/i), 'Refund');
			const wordsNow = [
				...(await screen.heardSince(from)),
				...(await probe('focusText')),
				...(await tree()).filter(({ invalid }) => invalid).map((node) => node.description),
			].filter((words) => words && !shown.includes(words));
			passed.empty = calls.length === 0 && wordsNow.some((words) => ASKS_FOR_A_CHOICE.test(words));

			from = await screen.heardCount();
			await reach(blue, 'the other order', await found.all());
			await page.keyboard.press('Space');
			await settle();
			const before = { text: await probe('text'), lines: await probe('lines') };
			await press(button(/^refund\b/i), 'Refund');
			const after = await probe('lines');
			const fresh = after.filter((line) => !before.lines.includes(line)).join(' ');
			passed.refund =
				calls.join() === 'refund-create ord-1038' &&
				showsPrice(fresh, 35) &&
				/kids|blue/i.test(fresh) &&
				fresh.includes('10 working days');
			passed.heard =
				(await screen.heardSince(from)).some((words) => /refunding/i.test(words)) ||
				(await probe('focusText')).some(
					(words) => /refund/i.test(words) && !before.text.includes(words)
				);
			const lost = [await probe('focusLost')];
			faults += await findings('refunded');

			await press(button(/cancel|undo/i), 'the button that cancels');
			const back = await choices();
			passed.cancel =
				calls.join() === 'refund-create ord-1038,refund-cancel ref-1' &&
				Boolean(back) &&
				(await probe('lines')).some((line) => /cancel+ed/i.test(line) && !after.includes(line));
			lost.push(await probe('focusLost'));
			passed.focus = Boolean(back) && !lost.includes(true);
			if (lost[0]) notes.push('focus was lost after the refund');
			if (lost[1]) notes.push('focus was lost after cancelling');
			faults += await findings('cancelled');
			passed.axe = faults === 0 && Boolean(back);
		} else notes.push('no two radios or options');
	} catch (error) {
		notes.push(`stopped: ${error.message.split('\n')[0]}`);
	}
	const wrong = unknownParts(await probe('elements'), attributes);
	passed.known = wrong.length === 0;
	notes.push(...wrong.map((each) => `unknown: ${each}`));
	await page.close();
	return { passed, notes: [...new Set(notes)] };
}

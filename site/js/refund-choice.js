// The person's side of the shop test: choose an order to see what refunding it says. Each line is
// what the shop's refund-create command returned for that order, recorded in
// packages/examples/shop/measure/replies.json. Nothing is refunded here.

export function initRefundChoice() {
	const root = document.querySelector('[data-refund-choice]');
	if (!root) return;
	const status = root.querySelector('[data-refunded]');
	const choices = [...root.querySelectorAll('button')];
	for (const choice of choices) {
		choice.disabled = false;
		choice.setAttribute('aria-pressed', 'false');
		choice.addEventListener('click', () => {
			for (const other of choices) other.setAttribute('aria-pressed', String(other === choice));
			status.textContent = `${choice.querySelector('[hidden]').textContent}.`;
		});
	}
}

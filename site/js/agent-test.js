// Plays back two recorded runs of the same job: an agent using a page, and the same agent calling
// that page's commands. Nothing here is acted out. site/data/agent-test.json holds each call with
// the time it happened. scripts/build-site-agent-test.mjs writes it from the measured runs, and
// writes both runs into the page as they ended. This script only plays them from the start.

import { reducedMotion, whileVisible } from './util.js';

const SPEED = 4;
/** How long before a click its target is ringed, in recorded milliseconds. */
const RING_LEAD = 900;

const root = document.querySelector('[data-two-ways]');
const find = (name) => root.querySelector(`[data-${name}]`);
const count = (value, one, many) => `${value.toLocaleString('en-US')} ${value === 1 ? one : many}`;

function player({ viewport, browser, commands }) {
	const picture = find('way-picture');
	const ring = find('way-ring');
	const now = find('way-now');
	const lines = [...find('way-list').children];
	const clock = find('test-clock');
	const note = find('test-note');
	const button = find('test-play');
	const pictures = [0, ...browser.calls.keys()].map((_, index) => {
		const image = new Image();
		image.dataset.src = `data/agent-test/${String(index).padStart(2, '0')}.webp`;
		return image;
	});
	const end = Math.max(browser.total.seconds, commands.total.seconds) * 1000;
	let shownPicture = -1;
	let shownCommands = -1;
	let frame = 0;

	const answered = (run, time) => run.calls.filter((call) => call.at + call.ms <= time).length;

	function tally(way, run, done, time) {
		const finished = time >= run.total.seconds * 1000;
		const chars = run.calls.slice(0, done).reduce((sum, call) => sum + call.chars, 0);
		// The agent's last call says it has finished, and reads nothing.
		root.querySelector(`[data-way-calls="${way}"]`).textContent = count(
			finished ? run.total.calls : done,
			'call',
			'calls'
		);
		root.querySelector(`[data-way-chars="${way}"]`).textContent = finished
			? `done in ${Math.round(run.total.seconds)} s`
			: `${count(chars, 'character', 'characters')} read`;
		return finished;
	}

	function showBrowser(time) {
		const done = answered(browser, time);
		const finished = tally('browser', browser, done, time);
		if (done !== shownPicture) {
			shownPicture = done;
			picture.src = pictures[done].dataset.src;
		}
		const next = browser.calls[done];
		const ringed = next?.box && time >= next.at - RING_LEAD;
		ring.hidden = !ringed;
		if (ringed) {
			const [x, y, w, h] = next.box;
			ring.style.setProperty('--x', x / viewport.width);
			ring.style.setProperty('--y', y / viewport.height);
			ring.style.setProperty('--w', w / viewport.width);
			ring.style.setProperty('--h', h / viewport.height);
		}
		now.textContent = finished
			? `Finished after ${browser.total.calls} calls.`
			: ringed
				? next.action
				: (browser.calls[done - 1]?.action ?? 'Starting');
	}

	function showCommands(time) {
		const done = answered(commands, time);
		tally('commands', commands, done, time);
		if (done === shownCommands) return;
		shownCommands = done;
		const shown = commands.calls.slice(0, done).flatMap((call) => call.lines).length;
		// The lines to come keep their place, so the page does not move while a run plays.
		for (const [index, line] of lines.entries()) line.toggleAttribute('data-coming', index >= shown);
	}

	function show(time) {
		clock.textContent = `${(time / 1000).toFixed(1)} s`;
		showBrowser(time);
		showCommands(time);
	}

	function finish() {
		cancelAnimationFrame(frame);
		frame = 0;
		show(end);
		button.textContent = 'Play both runs';
		note.textContent = `Two recorded runs, each close to the median time. Playback is ${SPEED} times faster.`;
	}

	function play() {
		cancelAnimationFrame(frame);
		for (const image of pictures) image.src = image.dataset.src;
		button.textContent = 'Skip to the end';
		note.textContent = `Playing ${SPEED} times faster than it happened.`;
		const started = performance.now();
		const tick = (at) => {
			const time = Math.max(0, at - started) * SPEED;
			if (time >= end) return finish();
			show(time);
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
	}

	button.addEventListener('click', () => (frame ? finish() : play()));
	button.disabled = false;
	return { play, finish };
}

/** Play both runs once when the reader reaches them. Until then the page shows how they ended. */
export async function initAgentTest() {
	if (!root) return;
	let data;
	try {
		data = await fetch('data/agent-test.json').then((response) => response.json());
	} catch {
		// The page shows how both runs ended without this.
		find('test-play').hidden = true;
		return;
	}
	const runs = player(data.replay);
	if (reducedMotion.matches) return;
	const observer = whileVisible(
		root,
		() => {
			observer.disconnect();
			runs.play();
		},
		() => {},
		0.45
	);
	reducedMotion.addEventListener('change', () => {
		observer.disconnect();
		if (reducedMotion.matches) runs.finish();
	});
}

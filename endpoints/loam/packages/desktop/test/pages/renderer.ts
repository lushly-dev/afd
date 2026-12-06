/**
 * P7-A3's main-frame side on the desktop (phase 7 specification, 3.2, 3.3 and 3.5): renderer frames made as 3.2 says
 * (`<iframe sandbox="allow-scripts">` on `<sandbox origin>/sandbox/renderer/`), started as 3.3 says with one
 * transferred port, and the port each start attempt was given, so a test reads what reached it. A sibling frame on the
 * sandbox origin posts a start to a renderer frame that is not its child, and a probe frame (`index-probe.html`, the
 * production bootstrap and kit beside P5-A2's `probe-frame.js`) answers D153's IPC posts. Every answer is plain JSON.
 */

const WORKER_VIEW = 'loam.worker-view';
const sandbox = (window as unknown as { loamSandboxOrigin: string }).loamSandboxOrigin;

/** One start attempt: what reached the port it transferred, in order. */
interface Attempt {
	heard: unknown[];
	port: MessagePort;
}

interface Made {
	frame: HTMLIFrameElement;
	attempts: Attempt[];
}

const made = new Map<number, Made>();
let count = 0;

/** A frame on the sandbox origin at `path`, as 3.2 makes the renderer's; answers its id once it has loaded. */
async function makeFrame(path: string): Promise<number> {
	const frame = document.createElement('iframe');
	frame.setAttribute('sandbox', 'allow-scripts');
	frame.setAttribute('aria-hidden', 'true');
	frame.setAttribute('tabindex', '-1');
	frame.dataset.loamProbe = 'p7-a3';
	frame.style.display = 'none';
	frame.src = new URL(path, sandbox).href;
	const loaded = new Promise<void>((resolve) =>
		frame.addEventListener('load', () => resolve(), { once: true })
	);
	document.body.append(frame);
	await loaded;
	const id = ++count;
	made.set(id, { frame, attempts: [] });
	return id;
}

function held(id: number): Made {
	const found = made.get(id);
	if (!found) throw new Error(`No frame ${id}`);
	return found;
}

/** A new attempt on frame `id`: the port the frame is given, whose other end records what reaches it. */
function attempt(id: number): { index: number; port: MessagePort } {
	const channel = new MessageChannel();
	const heard: unknown[] = [];
	channel.port1.onmessage = (event) => heard.push(event.data);
	const attempts = held(id).attempts;
	attempts.push({ heard, port: channel.port1 });
	return { index: attempts.length - 1, port: channel.port2 };
}

/**
 * The parent's start on frame `id`, in `shape`: `valid` as 3.3 gives it; `no-code` with a code that is not text;
 * `two-ports` with a second port; `wrong-kind` with another kind. Answers the attempt's index.
 */
function start(
	id: number,
	code: string,
	shape: 'valid' | 'no-code' | 'two-ports' | 'wrong-kind' = 'valid',
	context: Record<string, unknown> = { theme: 'light' }
): number {
	const target = held(id).frame.contentWindow;
	if (!target) throw new Error(`Frame ${id} has no window`);
	const { index, port } = attempt(id);
	if (shape === 'no-code')
		target.postMessage({ kind: WORKER_VIEW, code: 42, context }, '*', [port]);
	else if (shape === 'two-ports')
		target.postMessage({ kind: WORKER_VIEW, code, context }, '*', [
			port,
			new MessageChannel().port2,
		]);
	else if (shape === 'wrong-kind')
		target.postMessage({ kind: `${WORKER_VIEW}s`, code, context }, '*', [port]);
	else target.postMessage({ kind: WORKER_VIEW, code, context }, '*', [port]);
	return index;
}

/**
 * The same start on frame `id`, posted by the sibling frame `from` (`renderer-sibling.html`) through
 * `window.parent.frames`, so its `source` is not the renderer frame's parent. Answers the attempt's index and what the
 * sibling said of its post.
 */
async function startFromSibling(
	id: number,
	from: number,
	code: string
): Promise<{ index: number; sibling: string }> {
	const target = held(id).frame.contentWindow;
	const sibling = held(from).frame.contentWindow;
	if (!target || !sibling) throw new Error('A frame has no window');
	const frames = Array.from({ length: window.frames.length }, (_, index) => window.frames[index]);
	const { index, port } = attempt(id);
	const ack = new MessageChannel();
	const said = new Promise<string>((resolve) => {
		const timer = setTimeout(() => resolve('no answer from the sibling'), 10_000);
		ack.port1.onmessage = ({ data }) => {
			clearTimeout(timer);
			resolve(String(data));
		};
	});
	sibling.postMessage(
		{
			loamSibling: { target: frames.indexOf(target), kind: WORKER_VIEW, code, context: {} },
		},
		'*',
		[port, ack.port2]
	);
	return { index, sibling: await said };
}

/** Posts `data` on attempt `index`'s port of frame `id`: the app port's shell end. */
function post(id: number, index: number, data: unknown): void {
	const found = held(id).attempts[index];
	if (!found) throw new Error(`No attempt ${index} on frame ${id}`);
	found.port.postMessage(data);
}

/** What reached attempt `index` of frame `id`, after waiting up to `ms` for at least `least` messages. */
async function heard(id: number, index: number, least: number, ms: number): Promise<unknown[]> {
	const found = held(id).attempts[index];
	if (!found) throw new Error(`No attempt ${index} on frame ${id}`);
	const end = performance.now() + ms;
	while (found.heard.length < least && performance.now() < end)
		await new Promise((resolve) => setTimeout(resolve, 20));
	return [...found.heard];
}

/** The probe frame's port, after its `ready`. */
let probe: { port: MessagePort; ready: Record<string, unknown> } | undefined;

/** Makes the probe frame and hands it P5-A2's probe targets on one port, as `probe-frame.js` expects. */
async function probeReady(targets: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (probe) return probe.ready;
	const id = await makeFrame('/sandbox/renderer/index-probe.html');
	const channel = new MessageChannel();
	const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('The probe frame did not answer')), 15_000);
		channel.port1.onmessage = ({ data }) => {
			clearTimeout(timer);
			resolve(data as Record<string, unknown>);
		};
	});
	held(id).frame.contentWindow?.postMessage({ loamProbe: targets }, '*', [channel.port2]);
	probe = { port: channel.port1, ready: await ready };
	return probe.ready;
}

/** Asks the probe frame for `key` and answers its reply. */
async function ask(
	targets: Record<string, unknown>,
	key: string,
	ms = 60_000
): Promise<Record<string, unknown>> {
	await probeReady(targets);
	const port = probe?.port;
	if (!port) throw new Error('No probe frame');
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve({ timeout: `no ${key} answer in ${ms} ms` }), ms);
		port.onmessage = ({ data }) => {
			clearTimeout(timer);
			resolve(data as Record<string, unknown>);
		};
		port.postMessage({ key });
	});
}

/** The frames' elements as the page holds them. */
function frames(): Array<{ src: string | null; sandbox: string | null; connected: boolean }> {
	return [...made.values()].map(({ frame }) => ({
		src: frame.getAttribute('src'),
		sandbox: frame.getAttribute('sandbox'),
		connected: frame.isConnected,
	}));
}

(window as unknown as { loamRendererTest: unknown }).loamRendererTest = {
	makeFrame,
	start,
	startFromSibling,
	post,
	heard,
	probeReady,
	ask,
	frames,
};

/** A module, so its names stay its own (`frames` is also a global). */
export {};

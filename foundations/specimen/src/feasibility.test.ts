import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveStatic } from '../fixtures/serve-static.js';
import { createInProcessBench as createSpecimenBench } from './bench-runtime.js';
import { diffObservations } from './diff.js';
import type { ElementObservation, Observation } from './types.js';

const root = resolve(import.meta.dirname, '../fixtures');
let bench: Awaited<ReturnType<typeof createSpecimenBench>>;
let artifacts: string;

function element(capture: Observation, tag: string): ElementObservation {
	const found = capture.channels.elements.find((entry) => entry.tag === tag);
	if (!found) throw new Error(`No ${tag} observation in ${capture.manifest.specimenId}`);
	return found;
}

/** Each element's recorded role and name, by reference. */
function roles(capture: Observation): Record<string, ElementObservation['accessibility']> {
	return Object.fromEntries(
		capture.channels.elements.flatMap((entry) =>
			entry.accessibility ? [[entry.ref, entry.accessibility]] : []
		)
	);
}

async function serveLoopback(
	handler: RequestListener,
	hostname = '127.0.0.1'
): Promise<{ url: string; close(): Promise<void> }> {
	const server = createServer(handler);
	await new Promise<void>((resolveListen, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolveListen);
	});
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('No loopback server address');
	return {
		url: `http://${hostname}:${address.port}`,
		close: () =>
			new Promise<void>((resolveClose, reject) => {
				server.closeAllConnections();
				server.close((error) => (error ? reject(error) : resolveClose()));
			}),
	};
}

describe('native specimen feasibility in Chromium', () => {
	beforeAll(async () => {
		artifacts = await mkdtemp(join(tmpdir(), 'specimen-feasibility-'));
		bench = await createSpecimenBench({ root });
	});

	afterAll(async () => {
		await bench?.close();
		if (artifacts) await rm(artifacts, { recursive: true, force: true, maxRetries: 10 });
	});

	it('lists metadata and renders a selected case without executing unrelated modules', async () => {
		expect(bench.list().map((entry) => entry.id)).toContain('unrelated');
		const baseline = await bench.render({ id: 'baseline' });
		expect(baseline.channels.dom.raw).toContain('Save');
		expect(baseline.channels.console.errors).toEqual([]);
		await expect(bench.render({ id: 'unrelated' })).rejects.toThrow('unrelated-module-executed');
	});

	it('detects an adopted-stylesheet layout change with identical markup and ARIA', async () => {
		const baseline = await bench.render({ id: 'baseline' });
		const changed = await bench.render({ id: 'padded' });
		expect(changed.channels.dom.normalized).toBe(baseline.channels.dom.normalized);
		expect(changed.channels.a11y.snapshot).toBe(baseline.channels.a11y.snapshot);
		const before = element(baseline, 'button');
		const after = element(changed, 'button');
		expect(before.styles['padding-top']).toBe('8px');
		expect(after.styles['padding-top']).toBe('40px');
		expect(after.box.width).toBeGreaterThan(before.box.width + 60);
		expect(after.box.height).toBeGreaterThan(before.box.height + 60);
		const diff = diffObservations(baseline, changed);
		expect(diff.status).toBe('changed');
		expect(diff.differences.some((entry) => entry.channel === 'layout')).toBe(true);
		expect(diff.differences.some((entry) => entry.channel === 'styles')).toBe(true);
	});

	it('records overflow geometry and the clipping style', async () => {
		const capture = await bench.render({ id: 'clipped' });
		const clip = capture.channels.elements.find(
			(entry) => entry.attributes['data-probe'] === 'clip'
		);
		expect(clip).toBeDefined();
		expect(clip?.scroll.width).toBeGreaterThan(clip?.scroll.clientWidth ?? 0);
		expect(clip?.styles['overflow-x']).toBe('hidden');
	});

	it('observes native live state which is absent from markup attributes', async () => {
		const unchecked = await bench.render({ id: 'unchecked' });
		const checked = await bench.render({ id: 'checked' });
		expect(checked.channels.dom.normalized).toBe(unchecked.channels.dom.normalized);
		expect(element(unchecked, 'input').state.checked).toBe(false);
		expect(element(checked, 'input').state.checked).toBe(true);
		expect(
			diffObservations(unchecked, checked).differences.some((entry) => entry.channel === 'state')
		).toBe(true);
		const activated = await bench.render({ id: 'activated', checkpoint: 'checked' });
		expect(element(activated, 'input').state.checked).toBe(true);
		expect(activated.manifest.checkpoint.name).toBe('checked');
	});

	it('includes next-frame click and fill updates at action checkpoints', async () => {
		const clicked = await bench.render({ id: 'frame-updated', checkpoint: 'clicked' });
		expect(element(clicked, 'button').attributes['aria-pressed']).toBe('true');
		expect(clicked.channels.a11y.snapshot).toContain('[pressed]');
		for (const checkpoint of ['filled', 'after-run']) {
			const filled = await bench.render({ id: 'frame-updated', checkpoint });
			expect(element(filled, 'input').state.value).toBe('frame-value');
			expect(filled.channels.dom.raw).toContain('data-submitted="frame-value"');
			expect(filled.channels.dom.raw).toContain('data-clicked-before-input="true"');
		}
	});

	it('fills as Playwright 1.65 does: after inert, disabled and read-only clear', async () => {
		// Nine sequential 300 ms holds each land on Playwright's 500 ms retry tick (~720 ms), so the
		// chain runs ~8 s; raise the render deadline above the 10 s default for headroom under CI load.
		const filled = await bench.render({
			id: 'actionable',
			checkpoint: 'filled',
			timeoutMs: 20_000,
		});
		const root = filled.channels.dom.raw;
		// Each fill waited until its control was released: inert (also inside a delegatesFocus
		// host's shadow root) or read-only by `aria-readonly="TRUE"`.
		expect(root).toContain('data-date-inert="false"');
		expect(root).toContain('data-delegated-inert="false"');
		// A delegatesFocus host's inner control is the one checked for enabled and editable (#3385).
		expect(root).toContain('data-delegated-disabled="false"');
		expect(root).toContain('data-delegated-readonly="false"');
		// A host disabled or read-only itself (form-associated, `aria-disabled` or
		// `aria-readonly`) still holds the fill.
		expect(root).toContain('data-form-host-disabled="false"');
		expect(root).toContain('data-aria-host-disabled="false"');
		expect(root).toContain('data-aria-host-readonly="false"');
		// A delegatesFocus host with `contenteditable="false"` while read-only (`example-field`)
		// waits until `readonly` clears, and a `contenteditable="false"` sibling before an input is
		// skipped (#3447).
		expect(root).toContain('data-example-field-readonly="false"');
		expect(root).toContain('data-example-field-value="Ada"');
		expect(root).toContain('data-internals-host-readonly="false"');
		expect(root).toContain('data-internals-host-value="Grace"');
		expect(root).toContain('data-prefixed-value="ok"');
		expect(root).toContain('data-readonly-at-input="false"');
		// A nested contenteditable is filled with its outermost editable ancestor focused. Chromium
		// 159 focuses it on selecting the text in either order, so this records the result only.
		expect(root).toContain('data-editor-focus="outer"');
		// A malformed date no longer fails the fill: the browser leaves the field empty.
		expect(root).toContain('data-malformed-value=""');
	});

	it('names the state a fill waited for when the deadline passes', async () => {
		await expect(
			bench.render({ id: 'unactionable', checkpoint: 'after-run', timeoutMs: 3000 })
		).rejects.toThrow("target 'locked' is not enabled");
		await expect(
			bench.render({ id: 'unactionable-readonly', checkpoint: 'after-run', timeoutMs: 3000 })
		).rejects.toThrow("target 'locked' is not editable");
	});

	it("gives a dedicated worker the context's locale", async () => {
		const capture = await bench.render({
			id: 'worker-locale',
			context: { locale: 'fr-FR' },
		});
		expect(capture.channels.dom.raw).toContain('data-page-language="fr-FR"');
		expect(capture.channels.dom.raw).toContain('data-worker-language="fr-FR"');
	});

	describe('worker target attachment', () => {
		let frameSite: Awaited<ReturnType<typeof serveLoopback>>;
		let workerBench: Awaited<ReturnType<typeof createSpecimenBench>>;

		beforeAll(async () => {
			// The bench runs on 127.0.0.1. These headers put the cross-site localhost
			// frame in a separate renderer in the pinned Chromium headless shell.
			frameSite = await serveLoopback((_request, response) => {
				response.writeHead(200, {
					'Content-Type': 'text/html',
					'Cross-Origin-Opener-Policy': 'same-origin',
					'Cross-Origin-Embedder-Policy': 'require-corp',
					'Cross-Origin-Resource-Policy': 'cross-origin',
					'Origin-Agent-Cluster': '?1',
				});
				response.end(`<script>
					const script = new Blob(['postMessage(navigator.language)'], { type: 'text/javascript' });
					const worker = new Worker(URL.createObjectURL(script));
					worker.onmessage = e => parent.postMessage(e.data, '*');
				</script>`);
			}, 'localhost');
			const project = join(artifacts, 'worker-targets');
			await mkdir(join(project, 'public'), { recursive: true });
			await writeFile(
				join(project, 'public', 'sw.js'),
				'self.onmessage = e => e.ports[0].postMessage("active");'
			);
			await writeFile(
				join(project, 'workers.js'),
				`
				export const Service = {
					render() {
						const element = document.createElement('p');
						const ready = (async () => {
							await navigator.serviceWorker.register('/sw.js');
							const registration = await navigator.serviceWorker.ready;
							const channel = new MessageChannel();
							const reply = new Promise(resolve => { channel.port1.onmessage = e => resolve(e.data); });
							registration.active.postMessage('ping', [channel.port2]);
							element.textContent = await reply;
							channel.port1.close();
						})();
						return { element, ready };
					},
				};
				export const Frame = {
					render() {
						const element = document.createElement('iframe');
						element.src = ${JSON.stringify(frameSite.url)};
						const ready = new Promise(resolve => {
							const receive = event => {
								if (event.source !== element.contentWindow || event.origin !== new URL(element.src).origin) return;
								element.dataset.workerLanguage = event.data;
								removeEventListener('message', receive);
								resolve();
							};
							addEventListener('message', receive);
						});
						return { element, ready };
					},
				};
			`
			);
			await writeFile(
				join(project, 'specimen.config.json'),
				JSON.stringify({
					specimens: ['Service', 'Frame'].map((name) => ({
						id: name.toLowerCase(),
						title: name,
						module: './workers.js',
						exportName: name,
					})),
					staticDirs: ['./public'],
					network: { allow: [frameSite.url] },
				})
			);
			workerBench = await createSpecimenBench({ root: project });
		});

		afterAll(async () => {
			try {
				await workerBench?.close();
			} finally {
				await frameSite?.close();
			}
		});

		it('lets a service worker register, activate and answer the page', async () => {
			const capture = await workerBench.render({ id: 'service', timeoutMs: 8000 });
			expect(capture.channels.dom.raw).toContain('>active</p>');
		});

		it('gives a dedicated worker in an out-of-process iframe the page locale', async () => {
			const capture = await workerBench.render({ id: 'frame', context: { locale: 'fr-FR' } });
			expect(capture.channels.dom.raw).toContain('data-worker-language="fr-FR"');
		});
	});

	it('reports accessible-name and label-relationship changes', async () => {
		const named = await bench.render({ id: 'named' });
		const renamed = await bench.render({ id: 'renamed' });
		expect(named.channels.a11y.snapshot).toContain('Save');
		expect(renamed.channels.a11y.snapshot).toContain('Delete');
		expect(
			diffObservations(named, renamed).differences.some((entry) => entry.channel === 'a11y')
		).toBe(true);
		const labeled = await bench.render({ id: 'generated-one' });
		const broken = await bench.render({ id: 'broken-relationship' });
		expect(labeled.channels.a11y.snapshot).toContain('textbox "Account"');
		expect(broken.channels.a11y.snapshot).not.toContain('textbox "Account"');
		expect(
			diffObservations(labeled, broken).differences.some((entry) => entry.channel === 'a11y')
		).toBe(true);
		expect(diffObservations(labeled, broken).status).toBe('changed');
		expect(broken.channels.dom.normalized).toContain('missing-target');
	});

	it('canonicalizes generated identifiers while retaining relationship meaning', async () => {
		const first = await bench.render({ id: 'generated-one' });
		const second = await bench.render({ id: 'generated-two' });
		expect(first.channels.dom.raw).not.toBe(second.channels.dom.raw);
		expect(first.channels.dom.normalized).toBe(second.channels.dom.normalized);
		expect(diffObservations(first, second).status).toBe('no-change-observed');
	});

	it('captures hover and focus at explicit interaction checkpoints', async () => {
		const mounted = await bench.render({ id: 'interactive' });
		const hovered = await bench.render({ id: 'interactive', checkpoint: 'hovered' });
		const focused = await bench.render({ id: 'interactive', checkpoint: 'focused' });
		expect(element(mounted, 'button').styles.color).toBe('rgb(0, 0, 0)');
		expect(element(hovered, 'button').styles.color).toBe('rgb(255, 0, 0)');
		expect(element(focused, 'button').state.focused).toBe(true);
		expect(element(focused, 'button').styles['outline-width']).toBe('4px');
		await expect(bench.render({ id: 'interactive', checkpoint: 'missing' })).rejects.toThrow(
			/checkpoint/i
		);
	});

	it('distinguishes a narrow container from an actual mobile viewport', async () => {
		const framed = await bench.render({
			id: 'viewport',
			context: { viewport: { width: 1200, height: 900 }, container: { width: 375 } },
		});
		const mobile = await bench.render({
			id: 'viewport',
			context: { viewport: { width: 375, height: 812 }, container: { width: 375 } },
		});
		const desktopButton = element(framed, 'button');
		const mobileButton = element(mobile, 'button');
		expect(desktopButton.attributes['data-window-width']).toBe('1200');
		expect(desktopButton.attributes['data-mobile']).toBe('false');
		expect(desktopButton.box.width).toBe(600);
		expect(desktopButton.styles.color).toBe('rgb(0, 0, 0)');
		expect(mobileButton.attributes['data-window-width']).toBe('375');
		expect(mobileButton.attributes['data-mobile']).toBe('true');
		expect(mobileButton.box.width).toBe(187.5);
		expect(mobileButton.styles.color).toBe('rgb(255, 0, 0)');
	});

	it('waits for declared readiness and can render a fresh registration repeatedly', async () => {
		const ready = await bench.render({ id: 'async-ready' });
		expect(ready.channels.dom.raw).toContain('Ready');
		expect(ready.channels.dom.raw).not.toContain('Loading');
		const first = await bench.render({ id: 'baseline' });
		const second = await bench.render({ id: 'baseline' });
		expect(diffObservations(first, second).status).toBe('no-change-observed');
	});

	it('settles an element defined only in a scoped registry', async () => {
		const scoped = await bench.render({ id: 'scoped-registry' });
		expect(scoped.channels.dom.raw).toContain('Scoped and defined');
		expect(scoped.manifest.checkpoint.ready.outcome).toBe('ready');
	});

	it('snapshots the open modal dialog, not an empty tree, while the rest is inert', async () => {
		const modal = await bench.render({ id: 'modal-open' });
		expect(modal.channels.a11y.snapshot).toBe(
			'- dialog:\n  - heading "Palette" [level=2]\n  - button "Run"'
		);
		// Per element too: the inert paragraph behind it has no role.
		expect(roles(modal)).toEqual({
			'root/div:1/div:1/shadow/dialog:1': { role: 'dialog', name: '' },
			'root/div:1/div:1/shadow/dialog:1/h2:1': {
				role: 'heading',
				name: 'Palette',
				states: { level: 2 },
			},
			'root/div:1/div:1/shadow/dialog:1/button:1': { role: 'button', name: 'Run' },
		});
	});

	it('records each accessible element\u2019s computed role and name, ElementInternals included', async () => {
		const captured = await bench.render({ id: 'roles' });
		expect(captured.manifest.captureVersion).toBe('0.10');
		expect(roles(captured)).toEqual({
			// No attribute shows this role: only the accessibility tree has it.
			'root/div:1/specimen-probe-switch:1': {
				role: 'switch',
				name: 'Wi-Fi',
				states: { checked: true },
			},
			'root/div:1/specimen-probe:1/shadow/button:1': { role: 'button', name: 'Save' },
			'root/div:1/label:1/input:1': {
				role: 'checkbox',
				name: 'Accept terms',
				states: { checked: false },
			},
		});
		// Hidden from the tree, inside a closed shadow root, or generic: no role is recorded.
		expect(element(captured, 'specimen-probe-switch').attributes).toEqual({});
	});

	it('fails readiness, deadline and disposal errors and remains usable afterward', async () => {
		await expect(bench.render({ id: 'readiness-failure' })).rejects.toThrow('readiness-marker');
		await expect(bench.render({ id: 'readiness-timeout', timeoutMs: 100 })).rejects.toThrow(
			/timeout|timed out|deadline/i
		);
		await expect(bench.render({ id: 'disposal-failure' })).rejects.toThrow('disposal-marker');
		const recovered = await bench.render({ id: 'baseline' });
		expect(recovered.channels.dom.raw).toContain('Save');
	});

	it('writes a screenshot and exposes unsupported visual evidence', async () => {
		const path = join(artifacts, 'button.png');
		const captured = await bench.render({ id: 'baseline', screenshot: path });
		expect(captured.channels.visual.path).toBe(path);
		expect((await stat(path)).size).toBeGreaterThan(0);
		expect((await readFile(path)).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
		const canvas = await bench.render({ id: 'canvas' });
		expect(diffObservations(canvas, canvas, { requireVisual: true }).status).toBe(
			'insufficient-evidence'
		);
		const closed = await bench.render({ id: 'closed' });
		expect(closed.completeness.dom.status).toBe('partial');
		expect(closed.completeness.dom.reasons.join(' ')).toMatch(/closed|inaccessible/i);
		expect(closed.completeness.tokens.status).toBe('unsupported');
		expect(closed.channels.a11y.axe).toBe('not-run');
	});

	it('rejects unsupported play and slots instead of ignoring their behavior', async () => {
		for (const id of ['unsupported-play', 'unsupported-slots']) {
			await expect(bench.render({ id })).rejects.toThrow(/unsupported|play|slots/i);
		}
		const recovered = await bench.render({ id: 'baseline' });
		expect(recovered.channels.dom.raw).toContain('Save');
	});

	it('rejects unsupported scenario steps before executing earlier target actions', async () => {
		for (const id of ['unsupported-expectation', 'unsupported-command']) {
			const failure = await bench.render({ id, checkpoint: 'after-run' }).then(
				() => {
					throw new Error(`Unexpected successful render: ${id}`);
				},
				(error: unknown) => error
			);
			expect(failure).toBeInstanceOf(Error);
			if (!(failure instanceof Error)) throw new Error('Expected an Error rejection');
			expect(failure.message).toMatch(/unsupported|expect|command/i);
			expect(failure.message).not.toContain('action-executed-before-validation');
		}
		const recovered = await bench.render({ id: 'baseline' });
		expect(recovered.channels.dom.raw).toContain('Save');
	});

	it('marks natural animation observations partial and settles explicit captures', async () => {
		const natural = await bench.render({ id: 'animated', context: { motion: 'natural' } });
		expect(natural.completeness.layout.status).toBe('partial');
		expect(natural.completeness.styles.status).toBe('partial');
		expect(natural.completeness.layout.reasons.join(' ')).toMatch(/time-dependent/i);
		expect(diffObservations(natural, natural).status).toBe('insufficient-evidence');
		const settled = await bench.render({ id: 'animated', context: { motion: 'settled' } });
		const repeated = await bench.render({ id: 'animated', context: { motion: 'settled' } });
		expect(settled.completeness.layout.status).toBe('complete');
		expect(settled.completeness.styles.status).toBe('complete');
		expect(diffObservations(settled, repeated).status).toBe('no-change-observed');
	});

	it('marks ancestor transform animation partial and settles it explicitly', async () => {
		for (const id of ['body-animated', 'html-animated']) {
			const natural = await bench.render({ id, context: { motion: 'natural' } });
			expect(natural.completeness.layout.status).toBe('partial');
			expect(natural.completeness.styles.status).toBe('partial');
			expect(diffObservations(natural, natural).status).toBe('insufficient-evidence');
			const settled = await bench.render({ id, context: { motion: 'settled' } });
			const repeated = await bench.render({ id, context: { motion: 'settled' } });
			expect(settled.completeness.layout.status).toBe('complete');
			expect(settled.completeness.styles.status).toBe('complete');
			expect(diffObservations(settled, repeated).status).toBe('no-change-observed');
		}
	});

	it('settles primary, inert-document, and iframe-created shadow roots without throwing under motion: settled (#2384)', async () => {
		const project = await realpath(await mkdtemp(join(tmpdir(), 'specimen-multidoc-motion-')));
		const outDir = join(project, 'built');
		let multiDocBench: Awaited<ReturnType<typeof createSpecimenBench>> | undefined;
		let browser: Browser | undefined;
		let server: Awaited<ReturnType<typeof serveStatic>> | undefined;
		try {
			await writeFile(
				join(project, 'multidoc.js'),
				`
const animationCss = '@keyframes specimen-shadow-motion { from { transform: translateX(0); } to { transform: translateX(80px); } } .animated { animation: specimen-shadow-motion 2s linear infinite; width: 40px; height: 20px; background: red; }';
let inertDocument;
export const MultiDocMotion = {
 render() {
  const container = document.createElement('div');
  // 1. Inert secondary document (like FAST's inertDocument / scoped-registry helper):
  // attach a shadow root that stays inert AND one that is adopted into the live document.
  inertDocument ??= document.implementation.createHTMLDocument('');
  const inertOnly = inertDocument.createElement('div');
  inertOnly.attachShadow({ mode: 'open' }).innerHTML = '<p>Inert template</p>';

  const adoptedHost = inertDocument.createElement('div');
  adoptedHost.dataset.role = 'adopted';
  const adoptedRoot = adoptedHost.attachShadow({ mode: 'open' });
  adoptedRoot.innerHTML = '<style>' + animationCss + '</style><div class="animated">Adopted</div>';

  // 2. Same-origin iframe realm: attachShadow runs on the iframe's own Element.prototype,
  // then the host is adopted into the primary document.
  const iframe = document.createElement('iframe');
  document.body.append(iframe);
  const iframeDoc = iframe.contentDocument;
  const iframeHost = iframeDoc.createElement('div');
  iframeHost.dataset.role = 'iframe-adopted';
  const iframeRoot = iframeHost.attachShadow({ mode: 'open' });
  iframeRoot.innerHTML = '<style>' + animationCss + '</style><div class="animated">IframeAdopted</div>';
  iframe.remove();

  // 3. Primary-document shadow root with an animation.
  const primaryHost = document.createElement('div');
  primaryHost.dataset.role = 'primary';
  const primaryRoot = primaryHost.attachShadow({ mode: 'open' });
  primaryRoot.innerHTML = '<style>' + animationCss + '</style><div class="animated">Primary</div>';

  container.append(adoptedHost, iframeHost, primaryHost);
  window.__multiDocRoots = [adoptedRoot, iframeRoot, primaryRoot];
  window.__multiDocContainer = container;
  return container;
 }
};`
			);
			await writeFile(
				join(project, 'specimen.config.json'),
				JSON.stringify({
					specimens: [
						{
							id: 'multi-doc-motion',
							title: 'Feasibility/MultiDocMotion',
							module: './multidoc.js',
							exportName: 'MultiDocMotion',
						},
					],
				})
			);
			multiDocBench = await createSpecimenBench({ root: project });
			const natural = await multiDocBench.render({
				id: 'multi-doc-motion',
				context: { motion: 'natural' },
			});
			expect(natural.channels.console.errors).toEqual([]);
			expect(natural.completeness.layout.status).toBe('partial');
			expect(natural.completeness.styles.status).toBe('partial');

			const settled = await multiDocBench.render({
				id: 'multi-doc-motion',
				context: { motion: 'settled' },
			});
			const repeated = await multiDocBench.render({
				id: 'multi-doc-motion',
				context: { motion: 'settled' },
			});
			expect(settled.channels.console.errors).toEqual([]);
			expect(settled.completeness.layout.status).toBe('complete');
			expect(settled.completeness.styles.status).toBe('complete');
			expect(settled.channels.dom.raw).toContain('>Adopted<');
			expect(settled.channels.dom.raw).toContain('>IframeAdopted<');
			expect(settled.channels.dom.raw).toContain('>Primary<');
			expect(settled.channels.dom.raw).not.toContain('data-specimen-motion');
			expect(diffObservations(settled, repeated).status).toBe('no-change-observed');

			// Verify in-page settled -> natural restoration on the exact same shadow roots in Chromium.
			await multiDocBench.build(outDir);
			server = await serveStatic(outDir);
			browser = await chromium.launch({ headless: true });
			const page = await browser.newPage();
			await page.goto(`${server.url}/specimen.html?id=multi-doc-motion&motion=settled`);
			await page.frameLocator('iframe').locator('html[data-specimen-preview="ready"]').waitFor();
			const frame = page.frames().find((candidate) => candidate.parentFrame());
			if (!frame) throw new Error('No built specimen iframe for multi-doc-motion');
			const transition = await frame.evaluate(async () => {
				const win = window as unknown as {
					__multiDocRoots: ShadowRoot[];
					__multiDocContainer: HTMLElement;
					__specimen: { dispose(): Promise<void> };
				};
				const durations = () =>
					win.__multiDocRoots.map((root) => {
						const el = root.querySelector('.animated');
						return el ? getComputedStyle(el).animationDuration : null;
					});
				const settledDurations = durations();
				const settledCounts = win.__multiDocRoots.map((root) => root.adoptedStyleSheets.length);
				await win.__specimen.dispose();
				// Re-attach the same container after dispose() restored natural mode to check its roots.
				document.body.append(win.__multiDocContainer);
				const restoredDurations = durations();
				const restoredCounts = win.__multiDocRoots.map((root) => root.adoptedStyleSheets.length);
				return { settledDurations, settledCounts, restoredDurations, restoredCounts };
			});
			expect(transition.settledDurations).toEqual(['0s', '0s', '0s']);
			expect(transition.settledCounts).toEqual([1, 1, 1]);
			expect(transition.restoredDurations).toEqual(['2s', '2s', '2s']);
			expect(transition.restoredCounts).toEqual([0, 0, 0]);
		} finally {
			await browser?.close();
			await server?.close();
			await multiDocBench?.close();
			await rm(project, { recursive: true, force: true, maxRetries: 10 });
		}
	});

	it('marks a native declarative closed shadow root inaccessible', async () => {
		const capture = await bench.render({ id: 'declarative-closed' });
		expect(capture.completeness.dom.status).toBe('partial');
		expect(capture.completeness.dom.reasons.join(' ')).toMatch(/closed|inaccessible/i);
		expect(capture.channels.dom.raw).not.toContain('Opaque declarative internals');
		expect(element(capture, 'section').box.height).toBeGreaterThan(0);
		expect(diffObservations(capture, capture).status).toBe('insufficient-evidence');
	});

	it('captures a ready specimen without awaiting an application event stream to end', async () => {
		const server = await serveLoopback((_request, response) => {
			response.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Access-Control-Allow-Origin': '*',
				'Cache-Control': 'no-cache',
			});
			response.write('data: ready\n\n');
		});
		const project = await realpath(await mkdtemp(join(tmpdir(), 'specimen-stream-')));
		let streamingBench: Awaited<ReturnType<typeof createSpecimenBench>> | undefined;
		try {
			await writeFile(
				join(project, 'stream.js'),
				`
export const Stream = {
 render() {
  const element = document.createElement('p');
  element.textContent = 'Waiting for first event';
  const source = new EventSource(${JSON.stringify(server.url)});
  return {
   element,
   ready: new Promise((resolve, reject) => {
    source.onmessage = () => { element.textContent = 'Stream ready'; resolve(); };
    source.onerror = () => reject(new Error('stream connection failed'));
   }),
   dispose: () => source.close()
  };
 }
};
`
			);
			await writeFile(
				join(project, 'specimen.config.json'),
				JSON.stringify({
					specimens: [
						{ id: 'stream', title: 'Streaming', module: './stream.js', exportName: 'Stream' },
					],
					// The stream is another origin, which a page reaches only when allowed.
					network: { allow: [new URL(server.url).origin] },
				})
			);
			streamingBench = await createSpecimenBench({ root: project });
			const capture = await streamingBench.render({ id: 'stream', timeoutMs: 3000 });
			expect(capture.channels.dom.raw).toContain('Stream ready');
			expect(capture.manifest.source.digest.length).toBeGreaterThan(0);
		} finally {
			try {
				await streamingBench?.close();
			} finally {
				await server.close();
				await rm(project, { recursive: true, force: true, maxRetries: 10 });
			}
		}
	});

	it('loads Vite import forms and fails only the specimens whose module cannot bundle', async () => {
		const project = await realpath(await mkdtemp(join(tmpdir(), 'specimen-imports-')));
		let importBench: Awaited<ReturnType<typeof createSpecimenBench>> | undefined;
		try {
			await writeFile(join(project, 'notes.txt'), 'raw-notes-marker');
			await writeFile(join(project, 'dot.png'), Buffer.from([137, 80, 78, 71]));
			await writeFile(join(project, 'theme.css'), '.styled { background: url("./dot.png"); }');
			await writeFile(join(project, 'inline.css'), '.inline-only { color: red; }');
			await writeFile(
				join(project, 'good.js'),
				`import notes from './notes.txt?raw';
import inline from './inline.css?inline';
import './theme.css';
export const Good = {
 render() {
  const element = document.createElement('p');
  element.className = 'styled';
  element.textContent = notes + ' ' + (inline.includes('inline-only') ? 'inline-string' : 'missing');
  // Read once the bench has connected the element.
  const ready = new Promise((done) => setTimeout(() => { element.dataset.background = getComputedStyle(element).backgroundImage; done(); }, 0));
  return { element, ready };
 },
 targets: { picture: { role: 'img', name: 'Dot' } },
 scenario: [{ action: { hover: 'picture' } }, { capture: 'hovered' }],
};`
			);
			await writeFile(
				join(project, 'pictured.js'),
				`export const Pictured = { render() { const image = document.createElement('img'); image.alt = 'Dot'; image.width = 20; image.height = 20; return image; }, targets: { picture: { role: 'img', name: 'Dot' } }, scenario: [{ action: { hover: 'picture' } }, { capture: 'hovered' }] };`
			);
			await writeFile(join(project, 'broken.js'), 'export const Broken = {;');
			await writeFile(
				join(project, 'specimen.config.json'),
				JSON.stringify({
					specimens: [
						{ id: 'good', title: 'Good', module: './good.js', exportName: 'Good' },
						{ id: 'pictured', title: 'Pictured', module: './pictured.js', exportName: 'Pictured' },
						{ id: 'broken', title: 'Broken', module: './broken.js', exportName: 'Broken' },
					],
				})
			);
			importBench = await createSpecimenBench({ root: project });
			const good = await importBench.render({ id: 'good' });
			expect(good.channels.dom.raw).toContain('raw-notes-marker inline-string');
			expect(good.channels.dom.raw).toMatch(
				/data-background="url\(&quot;http:\/\/127\.0\.0\.1:\d+\/r\/[^/]+\/assets\/dot-[0-9a-f]{8}\.png&quot;\)"/
			);
			// Role targets name ARIA's `img`, which Chromium calls `image`.
			const pictured = await importBench.render({ id: 'pictured', checkpoint: 'hovered' });
			expect(pictured.manifest.checkpoint.name).toBe('hovered');
			await expect(importBench.render({ id: 'broken' })).rejects.toThrow(/Bundling failed/);
			// Fixing the module rebuilds the bench.
			await writeFile(
				join(project, 'broken.js'),
				`export const Broken = { render: () => Object.assign(document.createElement('p'), { textContent: 'fixed-marker' }) };`
			);
			expect((await importBench.render({ id: 'broken' })).channels.dom.raw).toContain(
				'fixed-marker'
			);
		} finally {
			await importBench?.close();
			await rm(project, { recursive: true, force: true, maxRetries: 10 });
		}
	});

	it('builds an independently loadable static bench within the shell budget', async () => {
		const output = join(artifacts, 'static');
		const result = await bench.build(output);
		expect(result.directory).toBe(output);
		expect(result.shellBytes).toBeGreaterThan(0);
		expect(result.shellBytes).toBeLessThanOrEqual(result.budget);
		expect(result.budget).toBe(71_500);
		expect(result.files.some((file) => file.endsWith('.js'))).toBe(true);
		expect((await readFile(join(output, 'specimen.html'), 'utf8')).length).toBeGreaterThan(0);
		const server = await serveStatic(output);
		let browser: Browser | undefined;
		try {
			browser = await chromium.launch({ headless: true });
			const page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			const report = JSON.parse(await readFile(join(output, 'specimen-build.json'), 'utf8')) as {
				chunks: { file: string; category: string }[];
			};
			const heavy = new Set(
				report.chunks
					.filter((chunk) => chunk.category === 'interaction' || chunk.category === 'accessibility')
					.map((chunk) => chunk.file)
			);
			const loaded: string[] = [];
			page.on('response', (response) => loaded.push(new URL(response.url()).pathname.slice(1)));
			await page.goto(server.url);
			// The index renders only after its stylesheet loads; wait for it, or a slow runner counts nothing.
			const heading = page.getByRole('heading', { name: 'Specimens' });
			const baseline = page
				.getByRole('region', { name: 'Feasibility' })
				.getByRole('link', { name: 'Baseline' });
			await heading.waitFor();
			await baseline.waitFor();
			expect(await heading.count()).toBe(1);
			expect(await baseline.count()).toBe(1);
			await page.goto(`${server.url}/specimen.html?id=baseline`);
			await page.frameLocator('iframe').getByRole('button', { name: 'Save' }).waitFor();
			expect(errors).toEqual([]);
			// A native specimen loads neither the helpers' runtime nor axe to be listed and mounted.
			expect(loaded.length).toBeGreaterThan(0);
			expect(loaded.filter((file) => heavy.has(file))).toEqual([]);
			await page.goto(`${server.url}/specimen.html?id=viewport&viewport=375x812&theme=dark`);
			await page.frameLocator('iframe').locator('.viewport-button').waitFor();
			const frame = page.frames().find((candidate) => candidate.parentFrame());
			if (!frame) throw new Error('No built specimen iframe');
			const captured = await frame.evaluate(() => window.__specimen.capture());
			expect(captured.viewport.width).toBe(375);
			expect(captured.viewport.media).toBe(true);
			expect(captured.elements.find((entry) => entry.tag === 'button')?.box.width).toBe(187.5);
			expect(
				await frame.evaluate(() => getComputedStyle(document.documentElement).colorScheme)
			).toBe('dark');
			await Promise.all([
				page.waitForURL(/[?&]theme=light(?:&|$)/),
				page.getByRole('combobox', { name: 'Theme' }).selectOption('light'),
			]);
			await page.frameLocator('iframe').locator('.viewport-button').waitFor();
			const lightFrame = page.frames().find((candidate) => candidate.parentFrame());
			if (!lightFrame) throw new Error('No specimen iframe after context change');
			expect(await lightFrame.evaluate(() => window.innerWidth)).toBe(375);
			expect(
				await lightFrame.evaluate(() => getComputedStyle(document.documentElement).colorScheme)
			).toBe('light');
			await Promise.all([
				page.waitForURL(/[?&]theme=high-contrast(?:&|$)/),
				page.getByRole('combobox', { name: 'Theme' }).selectOption('high-contrast'),
			]);
			await page.frameLocator('iframe').locator('.viewport-button').waitFor();
			const contrastFrame = page.frames().find((candidate) => candidate.parentFrame());
			if (!contrastFrame) throw new Error('No specimen iframe after the high-contrast change');
			expect(
				await contrastFrame.evaluate(() => ({
					colorScheme: getComputedStyle(document.documentElement).colorScheme,
					theme: document.documentElement.dataset.specimenTheme,
				}))
			).toEqual({ colorScheme: 'light', theme: 'high-contrast' });
			// The viewer's browser has no contrast preference; the preview says so.
			expect(await page.locator('#specimen-page-context-notice').textContent()).toContain(
				'prefers-contrast is no-preference from this browser, not more'
			);
			expect(errors).toEqual([]);
		} finally {
			try {
				await browser?.close();
			} finally {
				await server.close();
			}
		}
	});
});

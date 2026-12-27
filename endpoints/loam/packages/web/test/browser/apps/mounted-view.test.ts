/**
 * P5-B3's Chromium half for `shell-open`'s mounted-ui slot (phase 5 specification, 9.3, T32): a mounted AFD server,
 * through the test relay, lists two `ui://` views and serves a third it does not list; its entry carries the deployer's
 * `views = true`. A person's `shell-open` renders the listed view in main, in `loam-view-frame`'s two frames on the
 * sandbox origin, and this suite holds, from inside those frames, what T32 asks: the outer frame has no `allow` (no
 * `tools`), the inner one is opaque, under the view CSP with `form-action 'none'`, with no permission; its broker calls
 * its own instance's tools alone (9.3's amendment for #4860) and reads only the listed views; it hears that its instance
 * changed, whoever changed it (#4861); and the slot is the page's alone, so a reload shows none and fetches nothing. Desktop's half, on the same server (`mounted/view-server.ts`), is `desktop/test/mounted-view.test.ts`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type Frame, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packUmbel, untilInstance } from '../../mounted/support';
import {
	IMAGE,
	IMAGE_RGBA,
	OTHER,
	startViewServer,
	type ViewServer,
} from '../../mounted/view-server';
import {
	agentCall,
	type DeploymentSite,
	kernelCall,
	openShell,
	type ShellPage,
	serveDeployment,
	settle,
	surfacesIdle,
} from '../harness';

let browser: Browser;
let directory: string;
let fixture: ViewServer;
/** A second mounted instance's server, whose views the first's slot must not read. */
let another: ViewServer;
let site: DeploymentSite;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-mounted-view-'));
	// Its render takes longer than a mounted call's 60 seconds, as an image model's can (#4944).
	fixture = await startViewServer('probe', { renderMs: 61_000 });
	another = await startViewServer('other');
	const umbelPackage = await packUmbel();
	const entry = (instance: string, url: string) => [
		`[apps.${instance}]`,
		'app = "umbel"',
		`package = ${JSON.stringify(umbelPackage)}`,
		'transport = "http"',
		`prefix = ${JSON.stringify(instance)}`,
		`url = ${JSON.stringify(url)}`,
		'audience = "person"',
		// The deployer's opt-in (D169), and to MCP Tasks (Mail F8), which a view's long call runs as (#4944).
		'views = true',
		'tasks = true',
		'',
		// What its view may change, as the person (#4860): Loam's name for it, so the prefix and then the server's own.
		`[apps.${instance}.commands."${instance}-${instance}-picture-add"]`,
		'expose = { palette = true, agent = true }',
		'',
		`[apps.${instance}.commands."${instance}-${instance}-picture-render"]`,
		'expose = { palette = true, agent = true }',
		'',
	];
	site = await serveDeployment({
		sandbox: true,
		mounts: true,
		config: [
			'deployment_version = 4',
			'',
			...entry('probe', fixture.url),
			...entry('other', another.url),
		].join('\n'),
	});
	browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
	await browser?.close();
	await site?.close();
	await fixture?.close();
	await another?.close();
	await rm(directory, { recursive: true, force: true });
});

interface Answer {
	success: boolean;
	data?: Record<string, unknown>;
	error?: { code?: string; message?: string; suggestion?: string };
}

const target = (uri: string) => ({
	target: { kind: 'mounted-ui', instance: 'probe', uri, scope: { workspace: 'personal' } },
});

/** The slot's frame in main: its element, the proxy's frame, and the view's inside it. */
async function slotFrames(page: Page): Promise<{ outer: Frame; inner: Frame }> {
	const element = await page
		.locator('loam-main loam-view-frame[data-mounted-ui] iframe')
		.elementHandle();
	const outer = await element?.contentFrame();
	if (!outer) throw new Error('No outer frame');
	await expect.poll(() => outer.childFrames().length).toBe(1);
	const inner = outer.childFrames()[0] as Frame;
	await expect
		.poll(() => inner.evaluate(() => (window as { ready?: boolean }).ready === true))
		.toBe(true);
	return { outer, inner };
}

/** A request the view makes, and the shell's answer. */
const ask = (inner: Frame, method: string, params: unknown) =>
	inner.evaluate(
		({ method, params }) =>
			(
				window as unknown as {
					rpc(
						method: string,
						params: unknown
					): Promise<{ result?: unknown; error?: { data?: { code?: string } } }>;
				}
			).rpc(method, params),
		{ method, params }
	);

/** The view in main's slot, over `under` when it names an app. */
async function openView(under?: string): Promise<ShellPage> {
	const opened = await openShell(browser, site.origin);
	await untilInstance(opened.page, 'probe', 'ready');
	if (under) await kernelCall(opened.page, 'app-open', { instance: under });
	const answer = (await kernelCall(
		opened.page,
		'shell-open',
		target('ui://probe/thread')
	)) as Answer;
	expect(answer.success, JSON.stringify(answer.error)).toBe(true);
	expect(answer.data).toMatchObject({ changed: true });
	// The answer names the view; its HTML went to the slot alone.
	expect(JSON.stringify(answer)).not.toContain('Mounted probe');
	await surfacesIdle(opened.page);
	return opened;
}

describe('P5-B3: the mounted-ui slot in Chromium (T32)', () => {
	it('renders the listed view in two frames on the sandbox origin: no tools, opaque, no form, no permission', async () => {
		const opened = await openView();
		const { page } = opened;
		const { outer, inner } = await slotFrames(page);
		const frame = page.locator('loam-main loam-view-frame[data-mounted-ui] iframe');
		// The outer frame: the proxy on the sandbox origin, and no `allow`, so no `tools` and no permission delegated.
		expect(await frame.getAttribute('allow')).toBeNull();
		expect(await frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms');
		expect(new URL(outer.url()).origin).toBe(site.sandbox?.origin);
		expect(new URL(outer.url()).pathname).toBe('/sandbox/proxy.html');
		// The inner frame: `srcdoc`, no `allow-same-origin`, no `allow`.
		const innerAttributes = await outer.evaluate(() => {
			const element = document.querySelector('iframe') as HTMLIFrameElement;
			return {
				sandbox: element.getAttribute('sandbox'),
				allow: element.getAttribute('allow'),
				srcdoc: element.hasAttribute('srcdoc'),
			};
		});
		expect(innerAttributes).toEqual({
			sandbox: 'allow-scripts allow-forms',
			allow: null,
			srcdoc: true,
		});
		const inside = await inner.evaluate(() => {
			const policy =
				(
					document as unknown as {
						permissionsPolicy?: { allowsFeature(name: string): boolean };
						featurePolicy?: { allowsFeature(name: string): boolean };
					}
				).permissionsPolicy ??
				(document as unknown as { featurePolicy?: { allowsFeature(name: string): boolean } })
					.featurePolicy;
			const features = [
				'camera',
				'microphone',
				'geolocation',
				'clipboard-read',
				'clipboard-write',
				'display-capture',
				'payment',
				'usb',
				'fullscreen',
			];
			return {
				origin: origin,
				text: document.querySelector('h1')?.textContent,
				csp: document
					.querySelector('meta[http-equiv="Content-Security-Policy"]')
					?.getAttribute('content'),
				policy: policy !== undefined,
				allowed: features.filter((name) => policy?.allowsFeature(name)),
			};
		});
		expect(inside.origin).toBe('null');
		expect(inside.text).toBe('Mounted probe');
		expect(inside.csp).toContain("form-action 'none'");
		expect(inside.csp).toContain("default-src 'none'");
		expect(inside.csp).toContain("connect-src 'none'");
		expect(inside.policy).toBe(true);
		expect(inside.allowed).toEqual([]);
		expect(opened.errors).toEqual([]);
		// It cannot navigate the shell's page, nor read it.
		const before = page.url();
		const topRead = await inner.evaluate((shell) => {
			// Whether the engine throws here or refuses quietly, the page staying where it was is the guarantee (below).
			try {
				(top as Window).location.href = `${shell}/?hijacked`;
			} catch {}
			try {
				return (top as Window).document.title;
			} catch (cause) {
				return (cause as Error).name;
			}
		}, site.origin);
		expect(topRead).toBe('SecurityError');
		await page.waitForTimeout(300);
		expect(page.url()).toBe(before);
		// An engine may report the refused navigation on the console: that, and only that.
		opened.errors = opened.errors.filter(
			(error) => !error.startsWith('Unsafe attempt to initiate navigation')
		);
		expect(opened.errors).toEqual([]);
		// A form posts nowhere: `form-action 'none'` (asserted in the policy above) refuses it in the view's frame, and the
		// proxy's `frame-src` behind it. Which of the two reports first, and whether the view's report survives its frame
		// leaving, varies with load; that a policy refused it and nothing left for its action does not.
		const left: string[] = [];
		opened.context.on('request', (request) => {
			if (new URL(request.url()).hostname === 'example.com') left.push(request.url());
		});
		await inner.evaluate(() => (document.querySelector('form') as HTMLFormElement).submit());
		await expect
			.poll(
				() =>
					opened.violationFrames.filter(({ violation }) =>
						/^CSP violation: (form-action https:\/\/example\.com\/collect|frame-src https:\/\/example\.com)/.test(
							violation
						)
					).length,
				{ timeout: 10_000 }
			)
			.toBeGreaterThan(0);
		await page.waitForTimeout(500);
		expect(left).toEqual([]);
		await opened.context.close();
	});

	it('calls no tool but its own instance’s, and reads only the views its instance lists', async () => {
		const opened = await openView();
		const { page } = opened;
		const { inner } = await slotFrames(page);
		/** The tool calls the relay carried to the server, discovery's included. */
		const toolCalls = () =>
			(site.relay?.log ?? []).filter(({ rpc }) => rpc?.method === 'tools/call').length;
		const before = toolCalls();
		// Another instance's tool, the shell's, and the server's meta-tools, by any name.
		for (const name of ['other-ping', 'afd-call', 'app-list', 'shell-open', 'toast-show']) {
			const refused = await ask(inner, 'tools/call', { name, arguments: {} });
			expect(refused.result, name).toBeUndefined();
			expect(refused.error?.data?.code, name).toBe('VIEW_CALL_REFUSED');
		}
		expect(toolCalls()).toBe(before);
		// Its own instance's, as the person's call (#4860).
		expect(await ask(inner, 'tools/call', { name: 'probe-ping', arguments: {} })).toMatchObject({
			result: { isError: false, structuredContent: { success: true, data: { pong: true } } },
		});
		expect(toolCalls()).toBe(before + 1);
		// A listed view reads; one the server would serve but does not list, another scheme, or none, is refused.
		const listed = (await ask(inner, 'resources/read', { uri: 'ui://probe/other' })) as {
			result?: { contents: Array<{ uri: string; text: string }> };
		};
		expect(listed.result?.contents).toEqual([
			{ uri: 'ui://probe/other', mimeType: 'text/html;profile=mcp-app', text: OTHER },
		]);
		await untilInstance(page, 'other', 'ready');
		for (const uri of ['ui://other/thread', 'ui://probe/secret', 7]) {
			const refused = await ask(inner, 'resources/read', { uri });
			expect(refused.result, String(uri)).toBeUndefined();
			expect(refused.error?.data?.code, String(uri)).toBe('VIEW_CALL_REFUSED');
		}
		// Any other scheme is read as one of its instance's images, by a template it advertises: these match none, and
		// another instance's images are not its own (#4859).
		for (const uri of [
			'https://example.com/x',
			`${site.origin}/deployment.json`,
			'other://images/dot',
		]) {
			const refused = await ask(inner, 'resources/read', { uri });
			expect(refused.result, uri).toBeUndefined();
			expect(refused.error?.data?.code, uri).toBe('VIEW_RESOURCE_UNAVAILABLE');
		}
		expect(fixture.reads).not.toContain('ui://probe/secret');
		expect(another.reads).toEqual([]);
		// What a mounted view logs stays out of the page's console, as nothing it sent above reached it.
		await inner.evaluate(() =>
			parent.postMessage(
				{
					jsonrpc: '2.0',
					method: 'notifications/message',
					params: { level: 'error', data: 'mounted-view-log-marker' },
				},
				'*'
			)
		);
		expect(await ask(inner, 'ping', {})).toMatchObject({ result: {} });
		await page.waitForTimeout(200);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#4859: reads an image its instance serves by an advertised template, and draws it on a canvas', async () => {
		const opened = await openView();
		const { page } = opened;
		const { inner } = await slotFrames(page);
		const toolCalls = () =>
			(site.relay?.log ?? []).filter(({ rpc }) => rpc?.method === 'tools/call').length;
		const before = toolCalls();
		// Inside the view: read the image by its id, then draw it twice, as a `data:` URL and through `createImageBitmap`,
		// reading back a pixel of each. The view's frame allows `img-src data:` and a canvas (9.3's amendment, item 5).
		const drawn = await inner.evaluate(async () => {
			const rpc = (
				window as unknown as {
					rpc(
						method: string,
						params: unknown
					): Promise<{
						result?: { contents: Array<{ uri: string; mimeType: string; blob?: string }> };
						error?: unknown;
					}>;
				}
			).rpc;
			const answer = await rpc('resources/read', { uri: 'probe://images/dot' });
			const content = answer.result?.contents[0];
			if (!content?.blob) return { answer };
			const pixel = (source: CanvasImageSource, width: number, height: number) => {
				const canvas = document.createElement('canvas');
				canvas.width = width;
				canvas.height = height;
				const context = canvas.getContext('2d') as CanvasRenderingContext2D;
				context.drawImage(source, 0, 0);
				return Array.from(context.getImageData(1, 1, 1, 1).data);
			};
			const image = new Image();
			image.src = `data:${content.mimeType};base64,${content.blob}`;
			await image.decode();
			const bytes = Uint8Array.from(atob(content.blob), (char) => char.charCodeAt(0));
			const bitmap = await createImageBitmap(new Blob([bytes], { type: content.mimeType }));
			return {
				uri: content.uri,
				mimeType: content.mimeType,
				length: bytes.length,
				size: [image.naturalWidth, image.naturalHeight],
				fromUrl: pixel(image, image.naturalWidth, image.naturalHeight),
				fromBitmap: pixel(bitmap, bitmap.width, bitmap.height),
			};
		});
		expect(drawn).toEqual({
			uri: 'probe://images/dot',
			mimeType: 'image/png',
			length: IMAGE.length,
			size: [4, 4],
			fromUrl: [...IMAGE_RGBA],
			fromBitmap: [...IMAGE_RGBA],
		});
		// It reached the instance through the local relay by its template, and called no tool.
		const methods = (site.relay?.log ?? []).map(({ rpc }) => rpc?.method);
		expect(methods).toContain('resources/templates/list');
		expect(fixture.reads).toContain('probe://images/dot');
		expect(toolCalls()).toBe(before);
		// An id that is a path, or no image it serves, is refused, saying why.
		const path = await ask(inner, 'resources/read', { uri: 'probe://images/a/b' });
		expect(path.error?.data?.code).toBe('VIEW_RESOURCE_UNAVAILABLE');
		expect(fixture.reads).not.toContain('probe://images/a/b');
		const missing = await ask(inner, 'resources/read', { uri: 'probe://images/none' });
		expect(missing.error?.data?.code).toBe('VIEW_RESOURCE_UNAVAILABLE');
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#4860: hands its app a picture the person chose, and one it made, and reads each back by the id the app gave', async () => {
		const opened = await openView();
		const { page } = opened;
		const { inner } = await slotFrames(page);
		// Over the 1 MiB every other message keeps: a PNG's signature, then bytes no one decodes.
		const large = Buffer.concat([Buffer.from(IMAGE), Buffer.alloc(3 * 1024 * 1024, 7)]);
		await inner
			.locator('#picture')
			.setInputFiles({ name: 'a person’s sky.png', mimeType: 'image/png', buffer: large });
		const added = await inner.evaluate(async () => {
			const rpc = (
				window as unknown as {
					rpc(
						method: string,
						params: unknown
					): Promise<{
						result?: { structuredContent?: { data?: { id: string } } };
						error?: unknown;
					}>;
				}
			).rpc;
			const base64 = (blob: Blob) =>
				new Promise<string>((resolve, reject) => {
					const reader = new FileReader();
					reader.onload = () => resolve(String(reader.result).split(',')[1] as string);
					reader.onerror = () => reject(reader.error);
					reader.readAsDataURL(blob);
				});
			const add = async (title: string, blob: Blob) =>
				rpc('tools/call', {
					name: 'probe-picture-add',
					arguments: { title, picture: { mimeType: blob.type, data: await base64(blob) } },
				});
			const chosen = (document.querySelector('#picture') as HTMLInputElement).files?.[0] as File;
			const canvas = document.createElement('canvas');
			canvas.width = canvas.height = 8;
			const context = canvas.getContext('2d') as CanvasRenderingContext2D;
			context.fillRect(0, 0, 8, 8);
			const mask = await new Promise<Blob>((resolve) =>
				canvas.toBlob((blob) => resolve(blob as Blob), 'image/png')
			);
			return { chosen: await add('Sky', chosen), mask: await add('Mask', mask), bytes: mask.size };
		});
		expect(added.chosen).toMatchObject({
			result: { structuredContent: { success: true, data: { bytes: large.length } } },
		});
		expect(added.mask).toMatchObject({
			result: { structuredContent: { success: true, data: { bytes: added.bytes } } },
		});
		const id = added.chosen.result?.structuredContent?.data?.id as string;
		const kept = fixture.pictures.get(id);
		expect(kept).toMatchObject({ title: 'Sky', name: 'file-1.png' });
		expect(Buffer.from(kept?.bytes ?? []).equals(large)).toBe(true);
		// The app's id is what the view reads it back by (#4859).
		const maskId = added.mask.result?.structuredContent?.data?.id as string;
		expect(await ask(inner, 'resources/read', { uri: `probe://images/${maskId}` })).toMatchObject({
			result: { contents: [{ mimeType: 'image/png' }] },
		});
		// Not an image, and refused before it is sent.
		const text = await ask(inner, 'tools/call', {
			name: 'probe-picture-add',
			arguments: { picture: { mimeType: 'text/html', data: btoa('<p>') } },
		});
		expect(text.error?.data?.code).toBe('VIEW_CALL_REFUSED');
		expect(fixture.pictures.size).toBe(2);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#4861: an agent’s change appears in the open view, which reads its app again', async () => {
		const opened = await openView();
		const { page } = opened;
		const { inner } = await slotFrames(page);
		// What an app's own page does: hear that its app changed, then list its pictures through its own tool.
		await inner.evaluate(() => {
			const view = window as unknown as {
				rpc(method: string, params: unknown): Promise<{ result?: unknown }>;
				heard: unknown[];
			};
			view.heard = [];
			addEventListener('message', async ({ data, source }) => {
				const changed = data?.params?.['dev.loam/eventsChanged'];
				if (source !== parent || changed === undefined) return;
				view.heard.push(data);
				const { result } = (await view.rpc('tools/call', {
					name: 'probe-picture-list',
					arguments: {},
				})) as { result: { structuredContent: { data: { pictures: string[] } } } };
				(document.querySelector('h1') as HTMLElement).textContent =
					result.structuredContent.data.pictures.join(' ');
			});
		});
		const command = 'probe-probe-picture-add';
		const allowed = (await kernelCall(page, 'autonomy-set', {
			level: 'workspace',
			instance: 'probe',
			command,
			mode: 'act',
		})) as Answer;
		expect(allowed.success, JSON.stringify(allowed.error)).toBe(true);
		const picture = {
			id: 'a',
			name: 'a.png',
			mimeType: 'image/png',
			size: IMAGE.length,
			data: Buffer.from(IMAGE).toString('base64'),
		};
		const added = (await agentCall(page, command, { title: 'From an agent', picture })) as Answer;
		expect(added.success, JSON.stringify(added.error)).toBe(true);
		await expect.poll(() => inner.locator('h1').textContent()).toContain(String(added.data?.id));
		// The notice says that its app changed, and nothing of what.
		expect(await inner.evaluate(() => (window as unknown as { heard: unknown[] }).heard)).toEqual([
			{
				jsonrpc: '2.0',
				method: 'ui/notifications/host-context-changed',
				params: { 'dev.loam/eventsChanged': { kinds: ['mount-mutated'] } },
			},
		]);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#5635: the open view hears an agent at work in its app, until its slot closes', async () => {
		const opened = await openView();
		const { page } = opened;
		const { inner } = await slotFrames(page);
		await inner.evaluate(() => {
			const view = window as unknown as { worked: unknown[] };
			view.worked = [];
			addEventListener('message', ({ data, source }) => {
				const activity = data?.params?.['dev.loam/activity'];
				if (source === parent && activity) view.worked.push(activity);
			});
		});
		const worked = () =>
			inner.evaluate(() => (window as unknown as { worked: unknown[] }).worked) as Promise<
				Array<{ state: string }>
			>;
		const command = 'probe-probe-picture-list';
		// The slot listens once it shows, so an agent's first call may come too soon.
		await expect
			.poll(async () => {
				await agentCall(page, command, {});
				return (await worked()).length;
			})
			.toBeGreaterThan(1);
		expect((await worked()).slice(-2)).toEqual([
			{
				call: expect.any(String),
				state: 'started',
				command,
				agent: 'outside',
				client: 'shell-agent',
			},
			expect.objectContaining({ state: 'done', command }),
		]);
		// Another instance's work is not its app's.
		const before = (await worked()).length;
		await agentCall(page, 'other-other-picture-list', {});
		await agentCall(page, command, {});
		await expect.poll(async () => (await worked()).length).toBe(before + 2);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#5635: a view hears no more of an agent once another view has its slot', async () => {
		const opened = await openView();
		const { page } = opened;
		const command = 'probe-probe-picture-list';
		// The view that goes: what its frame is told, and it never says it has finished, so it stays in the page.
		await page.evaluate(() => {
			const main = document.querySelector('loam-shell')?.shadowRoot?.querySelector('loam-main');
			const old = main?.querySelector('loam-view-frame[data-mounted-ui]') as unknown as {
				activityChanged(hint: unknown): void;
				leave(): void;
			};
			const seen = window as unknown as { told: unknown[] };
			seen.told = [];
			old.activityChanged = (hint) => seen.told.push(hint);
			old.leave = () => {};
		});
		const told = () =>
			page.evaluate(() => (window as unknown as { told: unknown[] }).told.splice(0).length);
		await expect
			.poll(async () => {
				await agentCall(page, command, {});
				return told();
			})
			.toBeGreaterThan(0);
		expect(
			((await kernelCall(page, 'shell-open', target('ui://probe/other'))) as Answer).success
		).toBe(true);
		await expect.poll(() => page.locator('loam-view-frame[data-mounted-ui]').count()).toBe(2);
		await told();
		await agentCall(page, command, {});
		await page.waitForTimeout(200);
		expect(await told()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#5639: refuses a subscription that says who is calling, and opens nothing', async () => {
		const opened = await openView();
		const { inner } = await slotFrames(opened.page);
		// The address is one the instance lets this view watch, so only the claim can refuse it.
		const uri = 'probe://state/workspace';
		for (const key of ['dev.loam/account', 'dev.loam/callingApp']) {
			const claimed = await ask(inner, 'resources/subscribe', { uri, _meta: { [key]: {} } });
			expect(claimed.error?.data?.code, key).toBe('VIEW_CALL_REFUSED');
		}
		expect(fixture.activeSubscriptions()).toBe(0);
		expect((await ask(inner, 'resources/subscribe', { uri })).result).toEqual({});
		await opened.context.close();
	});

	it('#4861 Step 2a: hears an external server mutation without reload (mount-notified), refuses cross-project & skill:// watches, and cancels on slot close', async () => {
		const opened = await openView();
		const { page } = opened;
		const { inner } = await slotFrames(page);
		await inner.evaluate(() => {
			const seen: unknown[] = [];
			(window as unknown as { heard: unknown[] }).heard = seen;
			addEventListener('message', (event) => {
				const message = event.data as {
					method?: string;
					params?: { 'dev.loam/eventsChanged'?: { kinds?: string[] } };
				};
				if (
					event.source !== parent ||
					message?.method !== 'ui/notifications/host-context-changed' ||
					!message.params?.['dev.loam/eventsChanged']?.kinds?.includes('mount-notified')
				)
					return;
				seen.push(message);
				void (
					window as unknown as {
						rpc(
							method: string,
							params: unknown
						): Promise<{
							result?: { structuredContent?: { data?: { pictures?: string[] } } };
						}>;
					}
				)
					.rpc('tools/call', { name: 'probe-picture-list', arguments: {} })
					.then((answer) => {
						const list = answer.result?.structuredContent?.data?.pictures ?? [];
						const heading = document.querySelector('h1');
						if (heading) heading.textContent = list.join(',');
					});
			});
		});

		// Subscribe to the workspace state URI from inside the sandboxed iframe.
		const subscribed = await ask(inner, 'resources/subscribe', { uri: 'probe://state/workspace' });
		expect(subscribed.result).toEqual({});
		await expect.poll(() => fixture.activeSubscriptions()).toBe(1);

		// Cross-project URI is refused via server `canSubscribe` reading `dev.loam/scope`.
		const crossProject = await ask(inner, 'resources/subscribe', {
			uri: 'probe://state/project/other-proj',
		});
		expect(crossProject.error?.data?.code).toBe('VIEW_CALL_REFUSED');

		// skill:// URI is refused before reaching upstream.
		const skillRefused = await ask(inner, 'resources/subscribe', {
			uri: 'SKILL://probe/SKILL.md',
		});
		expect(skillRefused.error?.data?.code).toBe('VIEW_CALL_REFUSED');

		// External mutation OUTSIDE Loam triggers `notifications/resources/updated` -> coalesced `mount-notified`
		// -> sandboxed view re-reads via `probe-picture-list` and updates its DOM without reloading!
		const externalId = fixture.externalAddPicture('External agent edit');
		await expect.poll(() => inner.locator('h1').textContent()).toContain(externalId);
		expect(await inner.evaluate(() => (window as unknown as { heard: unknown[] }).heard)).toEqual([
			{
				jsonrpc: '2.0',
				method: 'ui/notifications/host-context-changed',
				params: { 'dev.loam/eventsChanged': { kinds: ['mount-notified'] } },
			},
		]);

		// Closing the slot cancels the upstream HTTP SSE subscription immediately.
		await kernelCall(page, 'section-open', { section: 'inbox' });
		await surfacesIdle(page);
		await expect.poll(() => fixture.activeSubscriptions()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	});

	it('#4944: runs its own command past 60 seconds as a task and gets its result, once, and no other instance’s', async () => {
		const opened = await openView();
		const { page } = opened;
		const { inner } = await slotFrames(page);
		/** The requests the relay carried to an instance's server, by JSON-RPC method. */
		const carried = (instance: string, method: string) =>
			(site.relay?.log ?? []).filter(
				(each) => each.instance === instance && each.rpc?.method === method
			).length;
		const before = { probe: carried('probe', 'tools/call'), other: carried('other', 'tools/call') };
		// Another instance's long command, by its server's name, is refused before anything is sent.
		const refused = await ask(inner, 'tools/call', {
			name: 'other-picture-render',
			arguments: { title: 'Elsewhere' },
		});
		expect(refused.error?.data?.code).toBe('VIEW_CALL_REFUSED');
		expect(carried('probe', 'tools/call')).toBe(before.probe);
		expect(carried('other', 'tools/call')).toBe(before.other);
		expect(another.renders()).toBe(0);
		const started = Date.now();
		const answer = (await ask(inner, 'tools/call', {
			name: 'probe-picture-render',
			arguments: { title: 'Slow sky' },
		})) as { result?: { isError?: boolean; structuredContent?: Answer } };
		expect(Date.now() - started).toBeGreaterThan(60_000);
		expect(answer.result?.isError).toBe(false);
		expect(answer.result?.structuredContent).toMatchObject({
			success: true,
			data: { id: expect.any(String) },
		});
		// Run once: one call that made a task, read until it ended, and no second run.
		expect(fixture.renders()).toBe(1);
		expect(carried('probe', 'tools/call')).toBe(before.probe + 1);
		expect(carried('probe', 'tasks/get')).toBeGreaterThan(0);
		expect(carried('other', 'tools/call')).toBe(before.other);
		expect(another.renders()).toBe(0);
		expect(opened.errors).toEqual([]);
		await opened.context.close();
	}, 150_000);

	it('D262: the palette copies nothing of what the view covers', async () => {
		const { page, context } = await openView('probe');
		await page.keyboard.press('ControlOrMeta+K');
		const row = page.locator('loam-palette violet-option').first();
		await row.waitFor();
		await page.locator('loam-palette input').fill('copy');
		await expect.poll(() => row.textContent()).toContain('for an agent');
		await row.click();
		// Because nothing there can be named, not because this page may not use the clipboard.
		await page.locator('loam-toast').getByText('Nothing was copied: open a project').waitFor();
		await context.close();
	});

	it('holds the slot transiently: another open replaces it, and a reload shows none and fetches nothing', async () => {
		const opened = await openView();
		const { page } = opened;
		await slotFrames(page);
		const slot = page.locator('loam-main loam-view-frame[data-mounted-ui]');
		// Main moved: the slot's frame goes.
		await kernelCall(page, 'section-open', { section: 'inbox' });
		await surfacesIdle(page);
		await expect.poll(() => slot.count()).toBe(0);
		// A change of person drops it, with no app open.
		expect(
			((await kernelCall(page, 'shell-open', target('ui://probe/thread'))) as Answer).success
		).toBe(true);
		await expect.poll(() => slot.count()).toBe(1);
		await kernelCall(page, 'auth-sign-in', {
			method: 'credentials',
			email: 'person@example.com',
			password: 'x',
		});
		await surfacesIdle(page);
		await expect.poll(() => slot.count()).toBe(0);
		await kernelCall(page, 'auth-sign-out');
		await surfacesIdle(page);
		// Open again, then reload: the slot was the page's alone.
		expect(
			((await kernelCall(page, 'shell-open', target('ui://probe/thread'))) as Answer).success
		).toBe(true);
		await expect.poll(() => slot.count()).toBe(1);
		const reads = fixture.reads.length;
		const relayed = site.relay?.log.length ?? 0;
		await page.reload();
		await page.waitForFunction(() => document.documentElement.dataset.loamHost === 'web');
		await untilInstance(page, 'probe', 'ready');
		await settle(page);
		await surfacesIdle(page);
		await page.waitForTimeout(500);
		expect(await slot.count()).toBe(0);
		expect(
			await page.evaluate(
				() =>
					document
						.querySelector('loam-shell')
						?.shadowRoot?.querySelector('loam-main')
						?.hasAttribute('data-mounted-ui') ?? false
			)
		).toBe(false);
		expect(fixture.reads.length).toBe(reads);
		// The relay carried no read of a resource since the reload, only the instance's own discovery.
		const since = (site.relay?.log ?? []).slice(relayed);
		expect(since.filter(({ rpc }) => rpc?.method === 'resources/read')).toEqual([]);
		await opened.context.close();
	});
});

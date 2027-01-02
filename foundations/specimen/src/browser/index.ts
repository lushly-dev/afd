import { RANDOM_SEED } from '../baseline.js';
import { normalizeDom } from '../normalize.js';
import type {
	BrowserObservation,
	CoverageClaim,
	EventDeclaration,
	ExpectationRecord,
	InspectResult,
	MountHandle,
	NativeAccessibility,
	ScenarioStep,
	SpecimenContext,
	SpecimenEntry,
	SpecimenModule,
	Target,
} from '../types.js';
import { undefinedElement } from '../undefined-elements.js';
import { captureDocument, colorSchemeOf, contextMismatches, customElementsIn } from './capture.js';
import { type EventRecorder, recordEvents } from './events.js';
import { installInstrumentation } from './instrumentation.js';
import { locate } from './locate.js';
import { installPageErrors, takePageErrors, watchPageErrors } from './page-errors.js';
import { describe, enrichSchema, type InstalledPlugins, installPlugins } from './plugins.js';
import { untilAnimationsEnd, untilQuiet } from './quiet.js';
import { nextFrame, realClearTimeout, realDelay, realSetTimeout } from './real-timers.js';
import type { StateRecorder } from './state.js';
import type { MountedStory, PreparedStory, StoryModule } from './story-runtime.js';
import { needsScenarioSupport, validateSpecimen } from './validate.js';

/**
 * Let a component's pending promises settle, as the awaits in Storybook's render phases do before
 * a play. Microtask turns only: any task would let a frame that is already due run first, and a
 * component that renders on its next frame would be ahead of where Storybook's play finds it.
 */
async function afterMicrotasks(): Promise<void> {
	for (let turn = 0; turn < 32; turn++) await null;
}

/** The first contentful paint, waiting briefly for one; `null` when nothing painted. */
function firstContentfulPaint(): Promise<number | null> {
	const read = () => performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null;
	const painted = read();
	if (painted !== null) return Promise.resolve(painted);
	return new Promise((resolve) => {
		const finish = () => {
			observer.disconnect();
			realClearTimeout(limit);
			resolve(read());
		};
		// `first-paint` arrives first and says nothing about content, so wait for the one asked for.
		const observer = new PerformanceObserver(() => {
			if (read() !== null) finish();
		});
		observer.observe({ type: 'paint' });
		const limit = realSetTimeout(finish, 2000);
	});
}

/** How long a retained story waits for its custom elements to be defined before capture. */
const UNDEFINED_ELEMENT_GRACE_MS = 250;
/** The longest a remount waits for what it shows to stop changing. */
const REMOUNT_QUIET_LIMIT_MS = 2000;
/** The longest a settled check waits, before and after it, for transitions and animations to end. */
const ANIMATIONS_END_LIMIT_MS = 1000;

export { installPage } from './page.js';

type Disposer = () => void | Promise<void>;

/** Retained stories' runtime, loaded on first use so native pages do not carry it. */
const storyRuntime = () => import('./story-runtime.js');
const loadExpectations = () => import('./expectations.js');
/** Clock pinning and in-page job driver runtime, loaded on first use. */
const jobRuntime = () => import('./job-runtime.js');

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isElement(value: unknown): value is HTMLElement {
	return value instanceof HTMLElement;
}

/** A mount with no declared targets, scenario or events of its own. */
const unscripted = () => ({ targets: {}, scenario: [], events: [] });

function toHandle(value: unknown): MountHandle {
	if (isElement(value)) return { element: value };
	if (isRecord(value) && isElement(value.element)) {
		for (const field of Object.keys(value)) {
			if (!['element', 'ready', 'dispose'].includes(field)) {
				throw new Error(`Unsupported mount handle field '${field}'.`);
			}
		}
		if (value.ready !== undefined && !(value.ready instanceof Promise)) {
			throw new Error('Mount handle ready must be a Promise.');
		}
		if (value.dispose !== undefined && typeof value.dispose !== 'function') {
			throw new Error('Mount handle dispose must be a function.');
		}
		return {
			element: value.element,
			ready: value.ready as Promise<void> | undefined,
			dispose: value.dispose as Disposer | undefined,
		};
	}
	throw new Error('A specimen renderer must return an HTMLElement or a mount handle.');
}

/**
 * Start `Math.random` from a fixed seed (mulberry32). A framework may draw a marker from it once
 * per page, as FAST does, and an unchanged component should serialize the same way twice.
 */
function seedRandom(seed: number): void {
	let state = seed;
	Math.random = () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

/** A specimen export, read with scenario support only when it needs that. */
async function validated(module: SpecimenModule, exportName: string) {
	return validateSpecimen(
		module,
		exportName,
		needsScenarioSupport(module[exportName]) ? await loadExpectations() : undefined
	);
}

/** Install before specimen imports so closed roots and motion have an explicit scope. */
export function installRuntime(loaders: Record<string, () => Promise<SpecimenModule>>): void {
	if (window.__specimen) throw new Error('The Specimens runtime is already installed.');
	seedRandom(RANDOM_SEED);
	installPageErrors();
	const instrumentation = installInstrumentation();
	const root = document.querySelector<HTMLElement>('#specimen-root');
	if (!root) throw new Error('The bench page must contain #specimen-root.');
	let mountRoot = root;
	let active = false;
	// A retained story, between resolve, mount and run.
	let story: { prepared: PreparedStory; mounted?: MountedStory } | undefined;
	let abort = new AbortController();
	// Installed once, before any specimen or story module loads.
	let installed: Promise<InstalledPlugins> | undefined;
	const plugins = () => {
		installed ??= installPlugins(loaders).then((registry) => {
			installedPlugins = registry.plugins.map(({ id, version }) => ({
				id,
				version: version ?? null,
			}));
			return registry;
		});
		return installed;
	};

	/** Load a retained story's module and preview after the plugins, and compose it. */
	async function prepareRetained(
		entry: SpecimenEntry,
		requestedContext: Partial<SpecimenContext>,
		options?: { authoritative?: boolean }
	): Promise<PreparedStory> {
		await plugins();
		const load = loaders[entry.id];
		if (!load || !entry.story) throw new Error(`No specimen module is registered for ${entry.id}.`);
		const preview = loaders.$preview;
		const [module, project] = await Promise.all([load(), preview?.()]);
		const { prepareStory } = await storyRuntime();
		return prepareStory(
			{ id: entry.id, title: entry.title, name: entry.story.name, exportName: entry.exportName },
			project as StoryModule | undefined,
			module as StoryModule,
			requestedContext,
			options
		);
	}
	let motion: 'natural' | 'settled' = 'natural';
	let requested: SpecimenContext | undefined;
	let jobMod: typeof import('./job-runtime.js') | undefined;
	const loadJob = async () => (jobMod ??= await jobRuntime());
	const disposers: Disposer[] = [];

	async function dispose(): Promise<void> {
		const errors: unknown[] = [];
		abort.abort();
		jobMod?.disposeJobRuntime();
		for (const disposer of disposers.splice(0).reverse()) {
			try {
				await disposer();
			} catch (error) {
				errors.push(error);
			}
		}
		mountRoot.replaceChildren();
		instrumentation.setMotionMode('natural');
		requested = undefined;
		nativeAccessibility = undefined;
		eventRecorder = undefined;
		active = false;
		abort = new AbortController();
		if (errors.length) {
			const details = errors
				.map((error) => (error instanceof Error ? error.message : String(error)))
				.join('; ');
			throw new AggregateError(errors, `Specimen disposal failed: ${details}`);
		}
	}

	function applyContext(context: SpecimenContext): void {
		const html = document.documentElement;
		const previousHtmlStyle = html.style.cssText;
		const previousLang = html.getAttribute('lang');
		const previousTheme = html.getAttribute('data-specimen-theme');
		const previousRootStyle = mountRoot.style.cssText;
		const headNodes = new Set(document.head.childNodes);
		const bodyNodes = new Set(document.body.childNodes);
		disposers.push(() => {
			html.style.cssText = previousHtmlStyle;
			if (previousLang === null) html.removeAttribute('lang');
			else html.lang = previousLang;
			if (previousTheme === null) html.removeAttribute('data-specimen-theme');
			else html.dataset.specimenTheme = previousTheme;
			mountRoot.style.cssText = previousRootStyle;
			for (const node of Array.from(document.head.childNodes))
				if (!headNodes.has(node)) node.remove();
			for (const node of Array.from(document.body.childNodes))
				if (!bodyNodes.has(node)) node.remove();
		});
		html.lang = context.locale;
		html.style.colorScheme = colorSchemeOf(context.theme);
		html.dataset.specimenTheme = context.theme;
		if (context.container) {
			mountRoot.style.width = `${context.container.width}px`;
			if (context.container.height !== undefined)
				mountRoot.style.height = `${context.container.height}px`;
		}
		motion = context.motion;
		requested = context;
		instrumentation.setMotionMode(motion);
	}

	/** Upgrade, fonts and a frame: the native readiness contract. */
	/** The mounted native specimen's declared events, when it has any. */
	let eventRecorder: EventRecorder | undefined;
	/** The mounted native specimen's accessibility policy. */
	let nativeAccessibility: NativeAccessibility | undefined;
	/** Tags a retained story still had undefined when it settled. */
	const undefinedTags = new Set<string>();
	/** The expectations that held, and the targets and commands they concern. */
	const expectations: ExpectationRecord[] = [];
	const namedTargets = new Map<string, Element>();
	const commandsRun: string[] = [];
	/** A specimen's declared claims, and those a play made as it ran. */
	let declaredClaims: CoverageClaim[] = [];
	const playClaims: {
		element: Element;
		obligation: string;
		expectation: string;
		checked?: boolean;
	}[] = [];
	(globalThis as { __specimenClaim?: unknown }).__specimenClaim = (
		element: Element,
		obligation: string,
		expectation: string,
		checked?: boolean
	) => {
		playClaims.push({
			element,
			obligation,
			expectation,
			...(checked === undefined ? {} : { checked }),
		});
		if (obligation.startsWith('state:'))
			stateRecorder?.claim(element, obligation, checked === true);
		expectations.push({ id: expectation, kind: 'play', target: element.localName });
	};
	/** The properties a coverage run asked to read live, by tag, and attributes set on those tags. */
	let observed: SpecimenEntry['observe'];
	let attributesSet: Set<string> | undefined;
	let formEvidence: { formData: Set<string>; validity: Set<string> } | undefined;
	/** A play's `person` and `script` windows and `state:` claims, in a contract or coverage run. */
	let stateRecorder: StateRecorder | undefined;
	/** The region `specimen-pattern-save` asked the next capture to extract. */
	let extract: SpecimenEntry['extract'];
	/** Loaded only when a render asks for a region, so an ordinary page carries none of it. */
	let regions: typeof import('./region.js') | undefined;
	let ledger: import('./region.js').ListenerLedger | undefined;
	/**
	 * Install the listener ledger before the entry's module loads, when its capture extracts a
	 * region: a retained story's module loads at resolve, a native one's at mount.
	 */
	const ensureLedger = async (entry: SpecimenEntry) => {
		if (!entry.extract) return;
		regions ??= await import('./region.js');
		ledger ??= regions.installLedger((sheet) => instrumentation.managed(sheet));
	};
	/** Specimen's own listeners, which the ledger must not count as the page's. */
	const quietly = <T>(operation: () => T): T => (ledger ? ledger.quiet(operation) : operation());
	const observeEntry = async (entry: SpecimenEntry) => {
		observed = entry.observe;
		extract = entry.extract;
		await ensureLedger(entry);
		// Only when asked, before the story's modules, so that an ordinary capture runs nothing extra.
		if (!observed || formEvidence) return;
		const [{ observeAttributes, observeFormEvidence }, { recordState }] = await Promise.all([
			loadExpectations(),
			import('./state.js'),
		]);
		// The page's own `FormData`, before form evidence wraps it: a window's read is not a play's.
		stateRecorder = recordState(entry.state ?? {}, FormData);
		formEvidence = observeFormEvidence();
		attributesSet = observeAttributes(new Set(Object.keys(observed)));
	};
	/** Whether the mounted native specimen declared a ready hook. */
	let readyHook = false;
	/** The installed plugins, once something has asked for them. */
	let installedPlugins: BrowserObservation['plugins'] = [];

	async function settle(options: { tolerateUndefined?: boolean } = {}): Promise<void> {
		// Each element's own registry: a name defined only in a scoped one never reaches the global
		// registry, so waiting there would hold the story to its deadline (#707).
		// A story's dialog or toast is often appended to the body, beside its root.
		const found = [...customElementsIn(story ? document.body : mountRoot)];
		const defined = Promise.all(
			found.flatMap(([registry, tags]) => [...tags].map((tag) => registry.whenDefined(tag)))
		);
		if (story || options.tolerateUndefined) {
			// A component may define an element only on intent, such as opening a disclosure, so a
			// story can hold a tag that stays undefined. Storybook does not wait for one either.
			await Promise.race([defined, realDelay(UNDEFINED_ELEMENT_GRACE_MS)]);
			for (const [registry, tags] of found)
				for (const tag of tags) if (!registry.get(tag)) undefinedTags.add(tag);
		} else await defined;
		instrumentation.setMotionMode(motion);
		await document.fonts.ready;
		await nextFrame();
	}

	/** Mount into a plain `div` in place of the bench's root. */
	function toCanvas(): void {
		if (mountRoot.localName === 'div') return;
		const canvas = document.createElement('div');
		canvas.id = mountRoot.id;
		mountRoot.replaceWith(canvas);
		mountRoot = canvas;
	}

	/**
	 * A retained story renders into a plain `div` in the body, as Storybook's runner gives it
	 * a canvas, and the page sets no theme, language or color scheme of its own: the
	 * project's decorators do that.
	 */
	async function mountRetained(
		entry: SpecimenEntry,
		context: SpecimenContext,
		options: { settle?: boolean }
	): Promise<{
		targets: Record<string, Target>;
		scenario: ScenarioStep[];
		events: EventDeclaration[];
	}> {
		if (!story) throw new Error(`Resolve ${entry.id} before mounting it.`);
		toCanvas();
		requested = context;
		motion = context.motion;
		instrumentation.setMotionMode(motion);
		if (context.container) {
			mountRoot.style.width = `${context.container.width}px`;
			if (context.container.height !== undefined)
				mountRoot.style.height = `${context.container.height}px`;
		}
		const { mountStory } = await storyRuntime();
		story.mounted = mountStory(story.prepared, mountRoot, abort.signal);
		if (options.settle !== false) await settle();
		return unscripted();
	}

	window.__specimen = {
		cancel() {
			abort.abort();
		},
		async pinClock(iso) {
			(await loadJob()).pinClock(iso);
		},
		advanceClock(ms) {
			if (!jobMod) throw new Error('pin.clock is not active.');
			jobMod.advanceClock(ms);
		},
		async runJob(element, entry, context, payload) {
			const [registry, mod] = await Promise.all([plugins(), loadJob()]);
			return mod.executeJobDriver(registry, element, entry, context, payload, abort.signal, settle);
		},
		async resolve(entry, requestedContext, defaults, options = {}) {
			if (!entry.story) return null;
			// A run counts what the story's module raises as it loads, as Vitest does.
			if (options.check) watchPageErrors();
			// What a run observes, the state recorder included, is in place before the story loads,
			// and after the plugins, which an observation never counted (it ran at mount before).
			await ensureLedger(entry);
			await plugins();
			await observeEntry(entry);
			const prepared = await prepareRetained(entry, requestedContext, {
				authoritative: options.authoritative,
			});
			const { prepareAccessibility, storyRenderContext } = await storyRuntime();
			// Only a run has a check to prepare for; a profile at mount should not count axe's bytes.
			if (options.check) await prepareAccessibility(prepared);
			story = { prepared };
			return {
				context: options.authoritative
					? ({ ...defaults, ...requestedContext } as SpecimenContext)
					: storyRenderContext(prepared, requestedContext, defaults),
				limitations: prepared.mismatches,
			};
		},
		async inspect(entry, requestedContext, defaults, manifestSchema) {
			const registry = await plugins();
			const limitations: string[] = [];
			let component: string | undefined;
			let args: Record<string, unknown>;
			let context: SpecimenContext;
			let composed: InspectResult['story'];
			if (entry.story) {
				const prepared = await prepareRetained(entry, requestedContext);
				const { storyRenderContext } = await storyRuntime();
				const { composed: annotations } = prepared;
				component = annotations.component;
				args = prepared.args;
				context = storyRenderContext(prepared, requestedContext, defaults);
				limitations.push(...prepared.mismatches);
				composed = {
					name: annotations.name,
					tags: annotations.tags,
					globals: describe(annotations.globals) as Record<string, unknown>,
					parameters: describe(annotations.parameters) as Record<string, unknown>,
					play: Boolean(annotations.play),
					decorators: annotations.decorators.length,
					render: annotations.renderSource,
					unsupported: prepared.unsupported,
					projectPolicy: prepared.projectPolicy,
				};
			} else {
				const load = loaders[entry.id];
				if (!load) throw new Error(`No specimen module is registered for ${entry.id}.`);
				const { meta, specimen } = await validated(await load(), entry.exportName);
				component = entry.component ?? meta.component;
				args = { ...meta.args, ...specimen.args };
				context = { ...defaults, ...requestedContext } as SpecimenContext;
			}
			// The module has loaded, so the component's definition is registered for schema sources.
			const schema = component
				? await enrichSchema(registry, component, manifestSchema ?? undefined)
				: undefined;
			if (component && !schema)
				limitations.push(
					`No schema source describes ${component}: its properties, slots and events are unknown.`
				);
			return {
				id: entry.id,
				component: component ?? null,
				schema: schema ?? null,
				args: describe(args) as Record<string, unknown>,
				context,
				...(composed ? { story: composed } : {}),
				limitations,
				plugins: registry.plugins.map((plugin) => ({
					id: plugin.id,
					runners: Object.keys(plugin.runners ?? {}),
					themes: Object.keys(plugin.themes ?? {}),
					tokens: plugin.tokens ? `${plugin.tokens.id}@${plugin.tokens.version}` : null,
				})),
			};
		},
		async command(element, runner, name, input) {
			const registered = (await plugins()).runners.get(runner);
			if (!registered) throw new Error(`No command runner '${runner}' is registered.`);
			const result = await registered.runner.run(element, name, input);
			commandsRun.push(name);
			return result;
		},
		bindEventTarget(name, element) {
			namedTargets.set(name, element);
			quietly(() => eventRecorder?.bind(name, element));
		},
		installEvents(declared) {
			if (!declared.length) return;
			const recorder = quietly(() => recordEvents(mountRoot, declared));
			eventRecorder = recorder;
			disposers.push(() => recorder.dispose());
		},
		stepStarted(id) {
			eventRecorder?.stepStarted(id);
		},
		async expect(expectation, element, resolvedDetail) {
			let detail: unknown;
			let kind: ExpectationRecord['kind'] = 'event';
			if ('event' in expectation) {
				if (!eventRecorder) throw new Error('This specimen declares no events to expect.');
				await eventRecorder.expect(expectation);
			} else if ('a11y' in expectation) {
				if (!element) throw new Error(`Target '${expectation.target}' did not resolve.`);
				if (resolvedDetail === undefined)
					throw new Error('a11y expectations require the native Specimen host.');
				namedTargets.set(expectation.target, element);
				detail = resolvedDetail;
				kind = 'a11y';
			} else {
				if (!element) throw new Error(`Target '${expectation.target}' did not resolve.`);
				namedTargets.set(expectation.target, element);
				const { expectOf } = await loadExpectations();
				detail = await expectOf(element, expectation, mountRoot);
				kind =
					'state' in expectation
						? 'state'
						: 'form' in expectation
							? 'form'
							: 'validity' in expectation
								? 'validity'
								: 'focus' in expectation
									? 'focus'
									: 'layout';
			}
			if (expectation.id)
				expectations.push({
					id: expectation.id,
					kind,
					target: expectation.target ?? null,
					...('event' in expectation ? { event: expectation.event } : {}),
					...('event' in expectation && expectation.absent ? { absent: true } : {}),
					...(detail === undefined ? {} : { detail }),
				});
		},
		async profileMetrics() {
			const readyMs = performance.now();
			const firstContentfulPaintMs = await firstContentfulPaint();
			const navigation = performance.getEntriesByType('navigation')[0] as
				| PerformanceNavigationTiming
				| undefined;
			const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
			const tree = { totalElements: 0, customElements: 0, shadowHosts: 0 };
			const roots: ParentNode[] = [document];
			for (const root of roots)
				for (const element of root.querySelectorAll('*')) {
					tree.totalElements += 1;
					if (element.localName.includes('-')) tree.customElements += 1;
					if (element.shadowRoot) {
						tree.shadowHosts += 1;
						roots.push(element.shadowRoot);
					}
				}
			return {
				readyMs,
				firstContentfulPaintMs,
				domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? 0,
				loadMs: navigation?.loadEventEnd ?? 0,
				...tree,
				requestCount: resources.length,
				transferSizeBytes: resources.reduce((sum, entry) => sum + entry.transferSize, 0),
			};
		},
		async checkAccessibility() {
			const run = async () => {
				const runtime = await storyRuntime();
				if (story?.mounted) return runtime.checkMountedStory(story.mounted);
				if (!active) throw new Error('Mount a specimen before checking it.');
				return runtime.checkNativeSpecimen(mountRoot, nativeAccessibility);
			};
			return jobMod ? jobMod.withRealTimers(run) : run();
		},
		async mountAndRun(entry, context, options = {}) {
			// One chain with no frame between the render and the play and no import after the
			// render, as Storybook's runner has it: a play and an accessibility check see a
			// component that renders on its next frame as Storybook does. The frame comes after.
			if (active)
				throw new Error('A specimen is already mounted; dispose it before mounting another.');
			active = true;
			watchPageErrors();
			await observeEntry(entry);
			const { runStory, checkSettledStory, failOnPageErrors } = await storyRuntime();
			await mountRetained(entry, context, { settle: false });
			if (!story?.mounted) throw new Error('A retained story did not mount.');
			await afterMicrotasks();
			let outcome = await runStory(story.mounted);
			await settle();
			if (options.settled) {
				// `settle` draws one frame; a component that defers a write to its next frame draws then.
				await nextFrame();
				await untilAnimationsEnd(ANIMATIONS_END_LIMIT_MS);
				outcome = await checkSettledStory(story.mounted, outcome);
				// The check restarts the page's own keyframe animations, and the capture comes next.
				await untilAnimationsEnd(ANIMATIONS_END_LIMIT_MS);
			}
			return failOnPageErrors(outcome, await takePageErrors());
		},
		async mount(entry, context) {
			if (active)
				throw new Error('A specimen is already mounted; dispose it before mounting another.');
			const load = loaders[entry.id];
			if (!load) throw new Error(`No specimen module is registered for ${entry.id}.`);
			active = true;
			await observeEntry(entry);
			if (entry.story) {
				try {
					return await mountRetained(entry, context, {});
				} catch (error) {
					active = false;
					throw error;
				}
			}
			// A saved copy has no ancestor the page gave it, as a retained story's canvas has none.
			if (entry.remount !== undefined && entry.isolated) toCanvas();
			applyContext(context);
			try {
				const registry = await plugins();
				const theme = registry.themes.get(context.theme);
				if (theme) {
					const undo = theme.preset({ document, root: mountRoot });
					if (typeof undo === 'function') disposers.push(undo as Disposer);
				}
				if (entry.remount) {
					// Markup taken from a case, mounted again: its module registers the components, and
					// the markup alone has to reproduce what the case showed. Settling waits for them;
					// no `play` runs, so the remount then waits until what it shows stops changing, such
					// as a fallback shown on an image's error event (#4035), and one more frame for
					// deferred writes (matching `mountAndRun` with `settled`).
					await load();
					declaredClaims = [];
					story = undefined;
					mountRoot.innerHTML = entry.remount;
					// A copy can name an element nothing defines; its capture records it as undefined.
					await settle({ tolerateUndefined: entry.isolated === true });
					await untilQuiet(mountRoot, REMOUNT_QUIET_LIMIT_MS, quietly);
					await nextFrame();
					return unscripted();
				}
				const module = await load();
				const { meta, specimen } = await validated(module, entry.exportName);
				nativeAccessibility = specimen.a11y;
				declaredClaims = specimen.coverage ?? [];
				const declaredEvents = specimen.events;
				if (declaredEvents?.length) {
					// Before the specimen exists, so that nothing it does while mounting is missed.
					const recorder = quietly(() => recordEvents(mountRoot, declaredEvents));
					eventRecorder = recorder;
					disposers.push(() => recorder.dispose());
				}
				for (const step of specimen.scenario ?? [])
					if ('command' in step && !registry.runners.has(step.command.runner))
						throw new Error(
							`Scenario step${step.id ? ` '${step.id}'` : ''} names command runner '${step.command.runner}', which no plugin registers${registry.runners.size ? `; the plugins register ${[...registry.runners.keys()].join(', ')}` : ''}.`
						);
				const args = { ...meta.args, ...specimen.args };
				if (specimen.dispose) disposers.push(specimen.dispose);
				const render = specimen.render ?? meta.render;
				let handle: MountHandle;
				if (render) {
					handle = toHandle(await render(args));
				} else {
					const component = entry.component ?? meta.component;
					if (!component) throw new Error('A specimen needs a component tag or a render function.');
					const element = document.createElement(component);
					for (const [key, value] of Object.entries(args)) {
						if (['__proto__', 'prototype', 'constructor'].includes(key))
							throw new Error(`Reserved argument: ${key}.`);
						Reflect.set(element, key, value);
					}
					handle = { element };
				}
				if (handle.dispose) disposers.push(handle.dispose);
				if (handle.dispose && specimen.dispose)
					throw new Error('Declare disposal on the mount handle or specimen, not both.');
				if (handle.ready && specimen.ready)
					throw new Error('Declare readiness on the mount handle or specimen, not both.');
				mountRoot.append(handle.element);
				for (const [registry, tags] of customElementsIn(mountRoot))
					for (const tag of tags) await registry.whenDefined(tag);
				readyHook = handle.ready !== undefined || specimen.ready !== undefined;
				await handle.ready;
				await specimen.ready?.();
				await settle();
				return {
					targets: specimen.targets ?? {},
					scenario: specimen.scenario ?? [],
					events: specimen.events ?? [],
				};
			} catch (error) {
				try {
					await dispose();
				} catch (cleanupError) {
					throw new AggregateError(
						[error, cleanupError],
						`Specimen mount and disposal failed: ${String(error)}; ${String(cleanupError)}`
					);
				}
				throw error;
			}
		},
		capture() {
			if (!active) throw new Error('Mount a specimen before capturing it.');
			instrumentation.setMotionMode(motion);
			const named = declaredClaims.map((claim) => namedTargets.get(claim.target));
			const { references, ...document } = captureDocument(
				mountRoot,
				instrumentation.closedHosts,
				observed,
				[...named, ...playClaims.map((claim) => claim.element)].filter(
					(element): element is Element => element !== undefined
				)
			);
			const refs = [...references];
			const observation: BrowserObservation = {
				...document,
				ready: {
					steps: ['upgrade', ...(readyHook ? ['ready-hook'] : []), 'fonts', 'frame'],
					outcome: undefinedTags.size ? 'elements-undefined' : 'ready',
				},
				plugins: installedPlugins,
				evidence: {
					expectations: [...expectations],
					claims: [
						...declaredClaims.map((claim, index) => ({
							...claim,
							ref: named[index] ? (refs.shift() ?? null) : null,
							source: 'declared' as const,
						})),
						...playClaims.map(({ element, obligation, expectation, checked }) => ({
							target: element.localName,
							ref: refs.shift() ?? null,
							obligation,
							checkpoint: 'after-run',
							expectations: [expectation],
							source: 'play' as const,
							...(checked === undefined ? {} : { checked }),
						})),
					],
					commands: [...commandsRun],
					formData: [...(formEvidence?.formData ?? [])].sort(),
					validity: [...(formEvidence?.validity ?? [])].sort(),
					attributesSet: [...(attributesSet ?? [])].sort(),
					...(stateRecorder ? { state: [...stateRecorder.records] } : {}),
				},
			};
			if (eventRecorder) observation.events = eventRecorder.read();
			if (extract && regions)
				observation.region = regions.extractRegion(mountRoot, extract, ledger);
			observation.limitations.push(...instrumentation.limitations);
			for (const tag of undefinedTags) observation.limitations.push(undefinedElement(tag));
			if (requested)
				observation.limitations.push(...contextMismatches(requested, observation.viewport));
			if (story) observation.limitations.push(...story.prepared.mismatches);
			return observation;
		},
		locate(selector) {
			return locate(mountRoot, selector);
		},
		async normalize(html) {
			return normalizeDom(html);
		},
		dispose,
	};
}

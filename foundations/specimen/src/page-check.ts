/**
 * `specimen-page-check`: open the page an agent has just written, once, and say what is wrong with it.
 * The page is a story file the project need not list, so nothing is registered first and no other story
 * is read: the project lends only what a page needs to look and run as it will, its preview, plugins,
 * static files and network rules. A project with no configuration lends nothing.
 */
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { type LoadedConfig, resolveConfig } from './config.js';
import type { SpecimenHostError } from './host.js';
import type {
	PageCheckError,
	PageCheckOptions,
	PageCheckPage,
	PageCheckRequest,
	PageCheckResult,
	PageCheckRule,
} from './page-check-types.js';
import { assertRealContained, assertRealFileContained, specimenDataDir } from './sets.js';
import type { AxeFinding, BenchConfig, SpecimenEntry, StoryOutcome, StoryRun } from './types.js';
import { undefinedElementsIn } from './undefined-elements.js';
import { parseConfig } from './validate.js';

const MAX_ERRORS = 10;
const MAX_TARGETS = 5;
const MAX_MESSAGE = 1_000;
const MAX_DETAIL = 400;
const HOW_TO_WRITE_A_PAGE =
	"Write the page as a story file: `export default { title: 'Draft' }`, then `export const Page = { render: () => element }`, where `element` is a DOM element or the library's template.";

const cut = (value: string, limit: number): string =>
	value.length > limit ? `${value.slice(0, limit - 1)}…` : value;

function notFound(message: string, root: string): SpecimenHostError {
	return Object.assign(new Error(message), {
		code: 'NOT_FOUND',
		suggestion: `Name a story file inside the project's root, ${root}, relative to it; or pass the root of the project that holds the file.`,
	});
}

/** The project's configuration as read, or an empty one where the default file is absent. */
async function readProject(
	options: PageCheckOptions
): Promise<{ root: string; file: string; text: string; config: BenchConfig }> {
	const root = await realpath(options.root);
	const file = resolve(root, options.configFile ?? 'specimen.config.json');
	let text: string;
	try {
		text = await readFile(file, 'utf8');
	} catch (error) {
		const absent = (error as NodeJS.ErrnoException).code === 'ENOENT';
		if (!absent || options.configFile !== undefined) throw error;
		return { root, file, text: '', config: {} };
	}
	try {
		return { root, file, text, config: parseConfig(JSON.parse(text)) };
	} catch (error) {
		// The caller named only a page, and would look for the mistake there.
		throw new Error(`${file}: ${(error as Error).message}`, { cause: error });
	}
}

/** The draft's real path. A caller over MCP may name any path, so only the project's files are opened. */
async function draftPath(root: string, file: string): Promise<string> {
	const path = resolve(root, file);
	try {
		await assertRealFileContained(root, path, `${file} is outside the project's root`);
		return await realpath(path);
	} catch (error) {
		const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
		throw notFound(missing ? `${file} does not exist` : (error as Error).message, root);
	}
}

/** The project with the draft as its only story file. A page is checked whatever its test tags say. */
function draftConfig(config: BenchConfig, base: string, path: string): BenchConfig {
	const { preview, staticDirs, network, plugins, test } = config;
	return {
		stories: [
			{
				directory: relative(base, dirname(path)).split(sep).join('/') || '.',
				// The host reads this as a glob.
				files: basename(path).replace(/[\\*?[\]{}()!@+]/g, '\\$&'),
			},
		],
		...(preview === undefined ? {} : { preview }),
		...(staticDirs === undefined ? {} : { staticDirs }),
		...(network === undefined ? {} : { network }),
		...(plugins === undefined ? {} : { plugins }),
		test: {
			include: [],
			settledAccessibility: true,
			...(test?.timeoutMs === undefined ? {} : { timeoutMs: test.timeoutMs }),
		},
	};
}

/** Why the file holds no page to open. */
function fileErrors({ stories, entries }: LoadedConfig, file: string): PageCheckError[] {
	const errors = (stories?.discovery.errors ?? []).map(({ message }): PageCheckError => {
		const syntax = message.includes('does not parse');
		return {
			kind: 'file',
			message: cut(message, MAX_MESSAGE),
			suggestion: syntax ? 'Fix the syntax error, then check the page again.' : HOW_TO_WRITE_A_PAGE,
		};
	});
	if (errors.length || entries.length) return errors;
	return [{ kind: 'file', message: `${file} exports no story`, suggestion: HOW_TO_WRITE_A_PAGE }];
}

const rulesOf = (findings: readonly AxeFinding[]): PageCheckRule[] =>
	findings.map(({ id, impact, help, targets, details }) => {
		const detail = details[0]?.replace(/\s+/g, ' ').trim();
		return {
			rule: id,
			impact,
			help,
			targets: targets.slice(0, MAX_TARGETS),
			...(targets.length > MAX_TARGETS ? { more: targets.length - MAX_TARGETS } : {}),
			...(detail ? { detail: cut(detail, MAX_DETAIL) } : {}),
		};
	});

/**
 * Axe's look at the settled page, or its only one. The earlier look, as the play ends, can fault what
 * a component draws on its next frame.
 */
function accessibilityOf({ a11y, settled = a11y }: StoryOutcome): PageCheckPage['accessibility'] {
	const { status, reason, violations, incompleteChecks } = settled;
	return {
		checked: status !== 'not-run' && reason === undefined,
		...(reason === undefined ? {} : { reason }),
		violations: rulesOf(violations),
		undecided: rulesOf(incompleteChecks),
	};
}

/** What a capture says it could not look into, among its other limitations. */
const NOT_CHECKED =
	/^(?:Context mismatch: |Closed shadow content |Possible declarative shadow content|Rendered iframe )/;

/** How the host words a browser that never started, or stopped: a run reports it as the page's fault. */
const NO_BROWSER = /^Chromium did not start\b|\bBrowser connection closed\b/;

/** Throw when what failed was the browser and not the page. The host starts it after it opens. */
function assertBrowser({ outcome, observation }: StoryRun): void {
	const [failure] = outcome.failures;
	if (observation || !failure || !NO_BROWSER.test(failure.message)) return;
	throw Object.assign(new Error(failure.message), {
		code: 'BROWSER_UNAVAILABLE',
		suggestion:
			'The browser did not start, or it stopped, so this says nothing about the page. Do what the message names, or run the check again.',
	});
}

const KINDS = {
	render: 'render',
	play: 'play',
	error: 'page',
	a11y: 'accessibility',
	'settled-a11y': 'accessibility',
} as const satisfies Record<StoryOutcome['failures'][number]['category'], PageCheckError['kind']>;

/** What one run of a page found, without what it found right. */
export function summarizePage(
	entry: Pick<SpecimenEntry, 'id' | 'exportName'>,
	{ outcome, observation }: StoryRun,
	root: string
): PageCheckPage {
	const own = (message: string) => cut(message.replaceAll(root, '.'), MAX_MESSAGE);
	const accessibility = accessibilityOf(outcome);
	const errors = outcome.failures
		// The settled look replaces the earlier one.
		.filter(({ category }) => category !== 'a11y' || outcome.settled === undefined)
		.map(({ category, message }): PageCheckError => ({ kind: KINDS[category], message }))
		// Violations are listed by rule instead.
		.filter(({ kind }) => kind !== 'accessibility' || !accessibility.violations.length);
	// An uncaught error reaches the console too, without the words before it.
	for (const message of new Set(observation?.channels.console.errors))
		if (!errors.some(({ kind, message: of }) => kind === 'page' && of.endsWith(`: ${message}`)))
			errors.push({ kind: 'console', message });
	const limitations = observation?.completeness.visual.reasons ?? [];
	const undefinedElements = undefinedElementsIn(limitations);
	return {
		story: entry.exportName,
		id: entry.id,
		valid: !errors.length && !undefinedElements.length && !accessibility.violations.length,
		errors: errors.slice(0, MAX_ERRORS).map((error) => ({ ...error, message: own(error.message) })),
		...(errors.length > MAX_ERRORS ? { moreErrors: errors.length - MAX_ERRORS } : {}),
		undefinedElements,
		notChecked: limitations.filter((limitation) => NOT_CHECKED.test(limitation)),
		accessibility,
		screenshot: observation?.channels.visual.path ?? null,
	};
}

/**
 * Open every story of one file in a browser and report its errors, the elements nothing defines, the
 * accessibility rules it breaks and a screenshot's path. A page that is wrong is a result; only a check
 * that cannot run throws, with a `code` and a `suggestion`.
 */
export async function checkPage(
	request: PageCheckRequest,
	options: PageCheckOptions
): Promise<PageCheckResult> {
	const project = await readProject(options);
	const { root } = project;
	const path = await draftPath(root, request.file);
	const file = `./${relative(root, path).split(sep).join('/')}`;
	const config = await resolveConfig({
		...project,
		config: draftConfig(project.config, dirname(project.file), path),
	});
	const errors = fileErrors(config, file);
	if (errors.length) return { file, valid: false, errors, stories: [] };

	// By file, because drafts tend to share a title and so their stories' ids.
	const pictures = join(specimenDataDir(root), 'pages', file.slice(0, -extname(file).length));
	await assertRealContained(root, pictures, `The screenshots' directory leaves the project's root`);
	await mkdir(pictures, { recursive: true });
	const { createInProcessBench } = await import('./bench-runtime.js');
	const { executablePath } = options;
	const bench = await createInProcessBench({ root, executablePath }, config);
	try {
		// A run reports a browser that cannot start as a page that did not render.
		await bench.open();
		const stories: PageCheckPage[] = [];
		for (const entry of config.entries) {
			// A story may choose its id, so it must stay one name in this directory.
			const screenshot = join(pictures, `${encodeURIComponent(entry.id)}.png`);
			// A page that does not draw leaves no picture of an earlier one behind.
			await rm(screenshot, { force: true });
			const run = (await bench.run({
				id: entry.id,
				screenshot,
				...(request.context === undefined ? {} : { context: request.context }),
				...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
			})) as StoryRun;
			// A run also reports a host that died as a page that did not render.
			await bench.open();
			assertBrowser(run);
			const page = summarizePage(entry, run, root);
			const theme = request.context?.theme;
			if (theme !== undefined && page.screenshot !== null) {
				const { timeoutMs } = request;
				const { story } = await bench.inspect({
					id: entry.id,
					context: { theme },
					...(timeoutMs === undefined ? {} : { timeoutMs }),
				});
				if (story?.globals.theme !== theme)
					page.notChecked.push(
						`The ${theme} theme was not applied: the project's preview has no theme global to set.`
					);
			}
			stories.push(page);
		}
		return { file, valid: stories.every(({ valid }) => valid), errors, stories };
	} finally {
		await bench.close();
	}
}

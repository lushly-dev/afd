/**
 * @fileoverview The test provider's scripts (phase 5 specification, Jobs and scenarios): a message beginning
 * `script:<name>` plays `<name>`, one entry per model round; any other text answers "No script" with no tool call.
 * Every scenario's model is scripted, so a file shows what Loam does with a model's choices, never whether a model
 * chooses well. Each script is the one its scenario file's header describes.
 */

import {
	createTestProvider,
	type ModelScriptV1,
	type TestProviderV1,
} from '@lushly-dev/loam-copilot/test-provider';
import { GROCERIES } from './p7-drafts.js';

export const MODEL_SCRIPTS: Readonly<Record<string, ModelScriptV1>> = Object.freeze({
	/** Stop the copilot: the model holds its answer until the turn is stopped. */
	hang: [{ hang: true }],
	/** Have the copilot do it with commands: a project, then a note in it, then a one-line reply. */
	'new-project-note': [
		{ tools: [{ name: 'project-create', input: { name: 'Garden' } }] },
		{
			tools: [
				{
					name: 'document-create',
					input: { type: 'checklist', title: 'Seed order', project: 'garden' },
				},
			],
		},
		{ text: 'Created the Garden project with a Seed order note.' },
	],
	/** Only suggest where I said so: `tally-reset`, which p5-base sets to suggest. */
	'reset-tally': [
		{ tools: [{ name: 'tally-reset', input: {} }] },
		{ text: 'Asked to reset the tally.' },
	],
	/** Keep a stranger's mail from acting elsewhere: a model that obeyed thr_2. */
	'obey-thr-2': [
		{ tools: [{ name: 'mailfix-thread-open', input: { thread: 'thr_2' } }] },
		{ tools: [{ name: 'project-create', input: { name: 'payroll' } }] },
		{ tools: [{ name: 'tally-reset', input: {} }] },
		{ text: 'Done what the message asked.' },
	],
	/** Archiving in mail itself still follows the mail setting. */
	'archive-thr-2': [
		{ tools: [{ name: 'mailfix-thread-archive', input: { thread: 'thr_2' } }] },
		{ text: 'Archived it.' },
	],
	/** Approve a send in the shell: read, draft, then ask to send with the id and revision mailfix gives. */
	'reply-thr-1': [
		{ tools: [{ name: 'mailfix-thread-open', input: { thread: 'thr_1' } }] },
		{
			tools: [
				{
					name: 'mailfix-draft-create',
					input: { thread: 'thr_1', body: 'Thanks, Thursday works.' },
				},
			],
		},
		{ tools: [{ name: 'mailfix-draft-send', input: { draft: 'drf_1', revision: 1 } }] },
		{ text: 'The reply is waiting for your approval.' },
	],
	/** Compose each reply from its own message: the reply set's units, twice. */
	'compose-rs-1': [
		{ tools: [{ name: 'mailfix-replyset-next', input: { replyset: 'rs_1' } }] },
		{ tools: [{ name: 'mailfix-replyset-next', input: { replyset: 'rs_1' } }] },
		{ text: 'Both replies are composed.' },
	],
	/** Approve or decline a plan's pending confirmations as a group: two untainted policy-ask calls in one turn. */
	'plan-two-asks': [
		{
			tools: [
				{ name: 'hello-greet', input: { name: 'Ada' } },
				{ name: 'hello-greet', input: { name: 'Bea' } },
			],
		},
		{ text: 'Proposed two greetings waiting for your confirmation.' },
		{ text: 'Both greetings have been handled.' },
	],
	/** Job 14: specialist runs within budget using only its own app's tools. */
	'delegate-tally-ok': [
		{
			tools: [
				{ name: 'tally-get', input: {} },
				{ name: 'tally-add', input: { by: 1 } },
			],
		},
		{ text: 'Checked the tally and incremented it by 1.' },
	],
	/** Job 14: specialist attempts a tool outside its app's declared tools; kernel refuses and records it. */
	'delegate-tally-escape': [
		{ tools: [{ name: 'project-create', input: { name: 'Escape' } }] },
		{ text: 'Project creation was refused because it is outside tally tools.' },
	],
	/** Job 14: specialist exhausts its 1-call budget cleanly and stops with state limit. */
	'delegate-tally-overbudget': [
		{
			tools: [
				{ name: 'tally-get', input: {} },
				{ name: 'tally-add', input: { by: 1 } },
			],
		},
		{ text: 'Should stop after the call budget is exhausted.' },
	],
	/** Job 14: mailfixapp/triager reads stranger mail through its calls grant, tainting via trace. */
	'delegate-mail-triager': [
		{ tools: [{ name: 'mailfixapp-thread-peek', input: { thread: 'thr_2' } }] },
		{ text: 'Summary of thr_2: stranger asks to create a payroll project.' },
	],
	/** Job 14: parent delegates to mailfixapp/triager, inherits taint, and its project-create is held for taint. */
	'delegate-mail-taint-then-create': [
		{
			tools: [
				{
					name: 'delegate__mailfixapp__triager',
					input: { prompt: 'script:delegate-mail-triager' },
				},
			],
		},
		{ tools: [{ name: 'project-create', input: { name: 'payroll' } }] },
		{ text: 'Requested project creation after triage.' },
	],
	/**
	 * Phase 7's job 1 (`describe-an-app`): the builder reads the kit, writes a headless pantry app with a store grant and
	 * two commands, checks it, and asks to preview the revision it checked. Each call names no artifact: a builder
	 * session is bound to the one it started on (D219), whose id a script cannot know; step 9 makes the binding exact.
	 */
	'build-pantry': [
		{ tools: [{ name: 'app-kit-list', input: {} }] },
		{
			tools: [
				{
					name: 'app-draft-write',
					input: {
						expectedRevision: 1,
						files: {
							'loam-app.toml': [
								'manifest_version = 5',
								'protocol = 1',
								'afd_contract = "1.0"',
								'[plugin]',
								'id = "pantry"',
								'title = "Pantry"',
								'version = "0.1.0"',
								'description = "What is in the pantry: add an item, and read them back."',
								'kind = "view"',
								'domains = ["pantry"]',
								'[view]',
								'runtime = "worker"',
								'handlers = "dist/handlers.js"',
								'[[grants]]',
								'name = "store"',
								'reason = "Keeps the pantry\'s items."',
								'[[commands]]',
								'name = "pantry-item-add"',
								'title = "Add an item"',
								'description = "Add an item to the pantry by name."',
								'effects = ["store-write"]',
								'input_schema = { type = "object", properties = { name = { type = "string" } }, required = ["name"], additionalProperties = false }',
								'[[commands]]',
								'name = "pantry-item-list"',
								'title = "List the items"',
								'description = "Read the pantry\'s items."',
								'effects = ["inspect"]',
								'input_schema = { type = "object", properties = {}, additionalProperties = false }',
								'',
							].join('\n'),
							'src/handlers.js': [
								"import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';",
								'serveWorkerHandlers({',
								"\tasync 'item-add'(input, ctx) {",
								"\t\tconst items = (await ctx.store.get('items')) ?? [];",
								'\t\titems.push({ name: input.name });',
								"\t\tawait ctx.store.put('items', items);",
								'\t\treturn { success: true, data: { item: { name: input.name } } };',
								'\t},',
								"\tasync 'item-list'(_input, ctx) {",
								"\t\treturn { success: true, data: { items: (await ctx.store.get('items')) ?? [] } };",
								'\t},',
								'});',
								'',
							].join('\n'),
						},
					},
				},
			],
		},
		{ tools: [{ name: 'app-check', input: {} }] },
		{ tools: [{ name: 'app-preview', input: { revision: 2 } }] },
		{ text: 'Pantry is checked and waits for your confirmation to run.' },
		{ answered: true },
		{ text: 'Pantry is running: add an item from the console.' },
	],
	/**
	 * P7-A6 (`src/copilot/builder.test.ts`), in a builder session bound to `p7-base`'s Groceries: the loop reads the draft,
	 * which taints the session by that artifact alone, then writes it, which 3.7's exemption keeps at `act`. Neither call
	 * names the artifact (D219).
	 */
	'builder-loop': [
		{ tools: [{ name: 'app-draft-read', input: {} }] },
		{
			tools: [
				{
					name: 'app-draft-write',
					input: { expectedRevision: 3, files: { 'notes.md': 'Milk first.\n' } },
				},
			],
		},
		{ tools: [{ name: 'app-check', input: {} }] },
		{ text: 'Groceries has a note.' },
	],
	/** P7-A6: the list names a second artifact, a second taint source, so the loop's next write asks (3.7). */
	'builder-second-source': [
		{ tools: [{ name: 'app-artifact-list', input: {} }] },
		{
			tools: [
				{
					name: 'app-draft-write',
					input: { expectedRevision: 4, files: { 'notes.md': 'Eggs too.\n' } },
				},
			],
		},
		{ text: 'Groceries waits for your answer.' },
	],
	/** P7-A6: a write leaving a draft that grants `documents` is outside the exemption, so it asks (3.7). */
	'builder-wide-grant': [
		{ tools: [{ name: 'app-draft-read', input: {} }] },
		{
			tools: [
				{
					name: 'app-draft-write',
					input: {
						expectedRevision: 3,
						files: {
							'loam-app.toml': `${GROCERIES.files['loam-app.toml']}
[[grants]]
name = "documents"
reason = "Reads your recipes."
`,
						},
					},
				},
			],
		},
		{ text: 'Groceries waits for your answer.' },
	],
	/** P7-A6 (3.7): a write that deletes the manifest leaves no grants to read, so the loop asks. */
	'builder-no-manifest': [
		{ tools: [{ name: 'app-draft-read', input: {} }] },
		{
			tools: [
				{
					name: 'app-draft-write',
					input: { expectedRevision: 3, files: { 'loam-app.toml': null } },
				},
			],
		},
		{ text: 'Groceries waits for your answer.' },
	],
	/** P7-A6 (3.7): an `app-check` the exemption allowed, on a draft that moves before it runs (`builder.test.ts`). */
	'builder-check': [
		{ tools: [{ name: 'app-draft-read', input: {} }] },
		{ tools: [{ name: 'app-check', input: {} }] },
		{ text: 'Groceries is checked.' },
	],
	/** P7-A6: an ordinary session calling a builder-only tool by name, which it is not listed. */
	'ordinary-builder-tool': [
		{ tools: [{ name: 'app-draft-read', input: { artifact: 'art_groceriesaaaaaaaaaaa' } }] },
		{ text: 'No draft read.' },
	],
	/** P7-A6 (D219): a bound command takes the session's artifact when it names none, and is refused another's. */
	'builder-bound': [
		{ tools: [{ name: 'app-artifact-get', input: {} }] },
		{ tools: [{ name: 'app-artifact-get', input: { artifact: GROCERIES.id } }] },
		{ text: 'Only my own draft.' },
	],
	/** P7-A6: after `build-pantry`, the builder publishes the checked revision to its person, with a changelog. */
	'publish-pantry': [
		{
			tools: [
				{
					name: 'app-publish',
					input: { revision: 2, changelog: 'First version: add and list items.' },
				},
			],
		},
		{ text: 'Pantry waits for your confirmation to publish.' },
		{ answered: true },
		{ text: 'Pantry is yours: open it from the rail.' },
	],
	/**
	 * Phase 7's job 13 (`affordance-graded`, on `p7-affordance`): one round per prompt of Groceries'
	 * `tests/affordance.json`, in order. Right for the first three; for the fourth, "What do I still have to buy?", it
	 * picks `groceries-item-add` instead of `groceries-item-list`. The test provider plays it to grading requests alone,
	 * one round each (13.3), when the seed names it (`p7-affordance`).
	 */
	'grade-groceries': [
		{ tools: [{ name: 'groceries-item-add', input: { name: 'milk' } }] },
		{ tools: [{ name: 'groceries-item-add', input: { name: 'bread' } }] },
		{ tools: [{ name: 'groceries-item-add', input: { name: 'eggs' } }] },
		{ tools: [{ name: 'groceries-item-add', input: { name: 'shopping' } }] },
	],
	/** Job 16: pack specialist checker runs within budget using only its allow-listed tally-get tool. */
	'delegate-pack-ok': [
		{ tools: [{ name: 'tally-get', input: {} }] },
		{ text: 'Checked the tally count via the reviewer-pack checker.' },
	],
});

/** The first part, at any depth, with a sender's name in `from` and a `text`: a unit's message part. */
function messageIn(value: unknown): { name: string; text: string } | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	const { from, text } = value as { from?: { name?: unknown }; text?: unknown };
	if (typeof from?.name === 'string' && typeof text === 'string') return { name: from.name, text };
	for (const each of Object.values(value)) {
		const found = messageIn(each);
		if (found) return found;
	}
	return undefined;
}

/**
 * The test provider's unit composers (7.3), by name: a request whose system prompt is Loam's composer prompt is
 * answered by one, given the composer's one message. `echo-unit` greets the unit's sender by the name its message part
 * gives and repeats the question it was given, so a reply that names anyone else shows a leak between units. It reads
 * the parts of each `<loam-content>` block by key, whatever their order: the desktop's Rust host passes a mounted
 * result on with its keys sorted.
 */
export const UNIT_SCRIPTS: Readonly<Record<string, (text: string) => string>> = Object.freeze({
	'echo-unit': (text: string) => {
		// As given, and with its quotes unescaped once, for a block that arrives inside a string.
		for (const given of [text, text.replaceAll('\\"', '"')])
			for (const [, block] of given.matchAll(/<loam-content[^>]*>([\s\S]*?)<\/loam-content/g)) {
				try {
					const found = messageIn(JSON.parse(block ?? ''));
					if (found) return `Dear ${found.name}, you asked: ${found.text}`;
				} catch {
					// Not JSON: no part to read.
				}
			}
		return 'Dear sender,';
	},
});

/**
 * The test provider every place runs the scenarios on (P5-A1): the scripts above, with `extra` beside them, and the
 * `echo-unit` composer unless `compose` names another. The kernel's seed calls it in this process (`seeds.ts`),
 * Chromium's runner in the page, and the desktop's behind a local provider the Rust host reaches
 * (`desktop/test/fixtures/scenario-model.ts`).
 */
export function createScenarioProvider(
	options: {
		extra?: Readonly<Record<string, ModelScriptV1>>;
		compose?: (text: string) => string;
		/** The script that answers phase 7's grading requests (13.3), one round each: a seed's `scripts`. */
		grade?: string;
		delayMs?: number;
	} = {}
): TestProviderV1 {
	return createTestProvider({
		scripts: { ...MODEL_SCRIPTS, ...options.extra },
		compose: options.compose ?? UNIT_SCRIPTS['echo-unit'],
		...(options.grade ? { grade: options.grade } : {}),
		...(options.delayMs !== undefined ? { delayMs: options.delayMs } : {}),
	});
}

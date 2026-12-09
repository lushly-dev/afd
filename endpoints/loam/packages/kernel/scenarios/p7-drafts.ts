/**
 * @fileoverview Phase 7's seeded drafts (phase 7 specification, Jobs and scenarios; D212, D222): the content of
 * `p7-base`, `p7-team` and their named overlays, as data. Every phase 7 scenario runs on one of them, selected by its
 * `seed:` tag (default `p7-base`), so no file's starting state is written only in a comment.
 *
 * Step 1 writes the seeds' content; the steps that build what a seed needs register it in `seeds.ts` beside
 * `p5-base`: `p7-base` with step 4's artifact store, the overlays with the steps that build their keys, `p7-team` with
 * milestone B's hosted lane. Until then {@link P7_SEEDS} names that step, and the runner holds every file on its seed.
 */

/** One draft as `p7-base` stores it: an artifact record's identity and its files at `revision`. */
export interface SeededDraftV1 {
	/** `art_` and 20 base-32 characters (5.1). */
	id: string;
	instance: string;
	title: string;
	/** The revision the person saw; a seeded draft is checked at it. */
	revision: number;
	owner: string;
	headless: boolean;
	/** The draft's files by path (5.3): text only, no `dist/`. */
	files: Readonly<Record<string, string>>;
}

/** Ada, `p4-base`'s person (`P4_PERSON`, held here so `seeds.ts` can import this file), and `p7-team`'s owner. */
export const P7_OWNER = 'mock-user-ada@example.com';

/** Bea, `p7-team`'s member. */
export const P7_MEMBER = 'mock-user-bea@example.com';

/**
 * The full version 5 manifest of a headless worker app (D212): shaped like tally's, with `plugin.description`, which
 * the core schema requires, and only the keys `ARTIFACT_MANIFEST_KEYS` accepts (3.7), so no `category`.
 */
const GROCERIES_MANIFEST = `manifest_version = 5
protocol = 1
afd_contract = "1.0"

[plugin]
id = "groceries"
title = "Groceries"
version = "0.1.0"
description = "A shopping list: add an item, and read the list back."
kind = "view"
domains = ["groceries"]

[view]
runtime = "worker"
handlers = "dist/handlers.js"

[[grants]]
name = "store"
reason = "Keeps the list."

[[commands]]
name = "groceries-item-add"
title = "Add an item"
description = "Add an item to the shopping list by name."
effects = ["store-write"]
input_schema = { type = "object", properties = { name = { type = "string", minLength = 1, maxLength = 200 } }, required = ["name"], additionalProperties = false }

[[commands]]
name = "groceries-item-list"
title = "List the items"
description = "Read the shopping list, oldest item first."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
`;

/**
 * The handlers (4.7, D205): commands named without their domain, results as `CommandResult`s, the store through the
 * call's context. The console line is what `draft-on-console` reads back from `app-draft-log-list`.
 */
const GROCERIES_HANDLERS = `import { serveWorkerHandlers } from '@lushly-dev/loam-sdk/remote';

/** @typedef {{ name: string }} Item */

serveWorkerHandlers({
	/** @param {{ name: string }} input */
	async 'item-add'(input, ctx) {
		/** @type {Item[]} */
		const items = (await ctx.store.get('items')) ?? [];
		items.push({ name: input.name });
		await ctx.store.put('items', items);
		console.info(\`Added \${input.name}\`);
		return { success: true, data: { item: { name: input.name } } };
	},
	async 'item-list'(_input, ctx) {
		return { success: true, data: { items: (await ctx.store.get('items')) ?? [] } };
	},
});
`;

/**
 * Groceries, `p7-base`'s one draft: checked and headless at revision 3, owned by Ada, with a `store` grant and two
 * commands (`draft-on-console`, `publish-to-self`, `usage-by-surface`, `export-and-import`).
 */
export const GROCERIES: SeededDraftV1 = Object.freeze({
	id: 'art_groceriesaaaaaaaaaaa',
	instance: 'groceries',
	title: 'Groceries',
	revision: 3,
	owner: P7_OWNER,
	headless: true,
	files: Object.freeze({
		'loam-app.toml': GROCERIES_MANIFEST,
		'src/handlers.js': GROCERIES_HANDLERS,
		'README.md': '# Groceries\n\nA shopping list: add an item, and read the list back.\n',
	}),
});

/**
 * `p7-base`'s autonomy row (its seed, "as `p5-base` does `tally-add`"): workspace `act` for agents on
 * `groceries-item-add`.
 */
export const P7_AUTONOMY: ReadonlyArray<readonly [string, string, 'act']> = Object.freeze([
	['groceries', 'groceries-item-add', 'act'] as const,
]);

/**
 * Milestone C's manifest additions, drafts that C0 makes exact: a document type the shell's table editor keeps (13.1,
 * D216), and the event `groceries-item-add` publishes (13.2), with the `events` grant that lets it.
 */
const DOCUMENT_TYPE = `
[[grants]]
name = "documents"
reason = "Reads and writes its own lists."

[[ui.documents]]
id = "groceries-list"
title = "Groceries list"
editor = { kit = "table" }
row_schema = { type = "object", properties = { name = { type = "string" }, quantity = { type = "number" } }, required = ["name"], additionalProperties = false }
`;
const ITEM_ADDED_EVENT = `
[[grants]]
name = "events"
reason = "Tells other apps when an item is added."

[[ui.automations.triggers]]
event = "item-added"
title = "Item added"
description = "An item was added to the list."
schema = { type = "object", properties = { name = { type = "string", maxLength = 200 } }, required = ["name"], additionalProperties = false }
`;

/**
 * `p7-events`' handlers: `item-add` also publishes `item-added` through the call's context (D230), named without the
 * app's id, and returns the event's id as `event`, which `automation-runs` reads back from the run (13.2).
 */
const ITEM_ADDED_HANDLERS = GROCERIES_HANDLERS.replace(
	'\t\tconsole.info(`Added ${input.name}`);\n\t\treturn { success: true, data: { item: { name: input.name } } };',
	"\t\tconsole.info(`Added ${input.name}`);\n\t\tconst published = await ctx.events.publish('item-added', { name: input.name });\n\t\treturn { success: true, data: { item: { name: input.name }, event: published.id } };"
);

/**
 * `affordance-graded`'s prompts (5.3's `tests/affordance.json`, 13.3; C0 makes the shape exact): each a request a person
 * might make and the command that answers it. The script `grade-groceries` picks right for the first three.
 */
const AFFORDANCE_PROMPTS = `${JSON.stringify(
	{
		prompts: [
			{ prompt: 'Put milk on the shopping list', expect: 'groceries-item-add' },
			{ prompt: 'Add two loaves of bread', expect: 'groceries-item-add' },
			{ prompt: 'I need eggs, note it down', expect: 'groceries-item-add' },
			{ prompt: 'What do I still have to buy?', expect: 'groceries-item-list' },
		],
	},
	null,
	'\t'
)}\n`;

/**
 * Groceries at revision 4 with `extra` appended to its manifest and `files` over its own. Whether it is published is
 * its seed's `publishedToSelf`.
 */
const revision4 = (extra: string, files: Record<string, string> = {}): SeededDraftV1 =>
	Object.freeze({
		...GROCERIES,
		revision: 4,
		files: Object.freeze({
			...GROCERIES.files,
			'loam-app.toml': `${GROCERIES_MANIFEST}${extra}`,
			...files,
		}),
	});

/** Groceries as Bea's, for milestone B's seeds. */
const BEAS_GROCERIES: SeededDraftV1 = Object.freeze({ ...GROCERIES, owner: P7_MEMBER });

const TEAM = Object.freeze([
	Object.freeze({ id: P7_OWNER, role: 'owner' as const }),
	Object.freeze({ id: P7_MEMBER, role: 'member' as const }),
]);

/** A seed of phase 7's: what it holds over its base, and the step that registers it in `seeds.ts`. */
export interface P7SeedV1 {
	base: 'p5-base' | 'p7-base' | 'p7-team' | 'p7-team-approved';
	/** `hosted` for milestone B's: phase 6's hosted lane, which local mode's one person cannot stand in for (D222). */
	lane: 'local' | 'hosted';
	holds: string;
	drafts: readonly SeededDraftV1[];
	/** Each draft whose version 1 is published to its owner, and so installed for them. */
	publishedToSelf: readonly string[];
	/** Each draft whose version 1 an owner approved for the team (milestone B). */
	approvedForTeam?: readonly string[];
	/** Drafts' team versions installed, by person (milestone B). */
	installed?: Readonly<Record<string, readonly string[]>>;
	/** The hosted lane's people: the owner first. */
	people?: readonly { id: string; role: 'owner' | 'member' }[];
	/** Scripts beside `MODEL_SCRIPTS` that its file plays (`model-scripts.ts`). */
	scripts?: readonly string[];
	/**
	 * Deployment apps' actions as read (13.2's `ui.automations.actions`), by instance: version 5 manifests over
	 * `p5-base`'s, as milestone B's overlay changes them, so no app's own file moves (14.15).
	 */
	automationActions?: Readonly<Record<string, readonly string[]>>;
	registeredBy: string;
}

/** Phase 7's seeds, by the name a `seed:` tag gives (D222). */
export const P7_SEEDS: Readonly<Record<string, P7SeedV1>> = Object.freeze({
	'p7-base': {
		base: 'p5-base',
		lane: 'local',
		holds:
			'Groceries, a checked headless draft at revision 3, owned by Ada; the act row for groceries-item-add',
		drafts: [GROCERIES],
		publishedToSelf: [],
		registeredBy:
			'step 4 (artifact); step 8 (P7_AUTONOMY, which backs Groceries once it is installed)',
	},
	'p7-team': {
		base: 'p7-base',
		lane: 'hosted',
		holds: 'Ada an owner, Bea a member who owns Groceries with version 1 published to herself',
		drafts: [BEAS_GROCERIES],
		publishedToSelf: [GROCERIES.id],
		people: TEAM,
		registeredBy: 'step 11',
	},
	'p7-team-approved': {
		base: 'p7-team',
		lane: 'hosted',
		holds: "p7-team with version 1 approved for the team by Ada (team-publish-approved's end)",
		drafts: [BEAS_GROCERIES],
		publishedToSelf: [GROCERIES.id],
		approvedForTeam: [GROCERIES.id],
		people: TEAM,
		registeredBy: 'step 12',
	},
	'p7-team-installed': {
		base: 'p7-team-approved',
		lane: 'hosted',
		holds: "p7-team-approved with version 1 installed by Ada (install-a-team-app's middle)",
		drafts: [BEAS_GROCERIES],
		publishedToSelf: [GROCERIES.id],
		approvedForTeam: [GROCERIES.id],
		installed: { [P7_OWNER]: [GROCERIES.id] },
		people: TEAM,
		registeredBy: 'step 13',
	},
	'p7-doctype': {
		base: 'p7-base',
		lane: 'local',
		holds: 'Groceries at revision 4 declaring groceries-list (editor table), published to Ada',
		drafts: [revision4(DOCUMENT_TYPE)],
		publishedToSelf: [GROCERIES.id],
		registeredBy: 'step 15',
	},
	'p7-events': {
		base: 'p7-base',
		lane: 'local',
		holds:
			'Groceries at revision 4 declaring the trigger item-added, which groceries-item-add publishes, published to Ada; tally offering tally-add as an action',
		drafts: [revision4(ITEM_ADDED_EVENT, { 'src/handlers.js': ITEM_ADDED_HANDLERS })],
		publishedToSelf: [GROCERIES.id],
		automationActions: { tally: ['tally-add'] },
		registeredBy: 'step 16',
	},
	'p7-affordance': {
		base: 'p7-base',
		lane: 'local',
		holds:
			'Groceries at revision 4 with four prompts in tests/affordance.json, graded by grade-groceries',
		drafts: [revision4('', { 'tests/affordance.json': AFFORDANCE_PROMPTS })],
		publishedToSelf: [],
		// The script the test provider answers its grading requests with (13.3), one round per prompt.
		scripts: ['grade-groceries'],
		registeredBy: 'step 17',
	},
});

/**
 * @fileoverview The command palette's host for `loam-shell` (phase 0 specification, 7): the palette's
 * search, run and close, each a command, and its rows' flags from the kernel's command summaries. It loads
 * with the palette, when the page is idle, so first paint holds only the boundary (phase 2 specification,
 * 2.4). A document's row, `palette-search`'s `kind: 'document'`, opens it with `document-open`; an app's, `kind: 'app'`,
 * opens its page with `app-open` (D272); a setting's,
 * `kind: 'setting'`, opens the settings section at its key with `section-open` (phase 4 specification, 3.10); a query that
 * starts `new` lists what New creates, as `New: <title>`, from the `new` chunk, loaded on that first query
 * (documents specification, 7 and 8.2). A query for the inbox lists "Open inbox" first, `section-open { section:
 * 'inbox' }` (phase 4 specification, 7.1 and 10.3).
 *
 * Phase 4's step 6 (its 7.1; A-P0-1): every enabled, loaded app's commands are listed, ranked by the active app, each
 * naming its app; a command that needs input runs through `palette-run`, whose prompt asks for it in the slot.
 */

import {
	type CommandSummary,
	type LoamKernel,
	type PaletteItem,
	type ScopeV1,
	SHELL_KEY_ACTIONS,
} from '@lushly-dev/loam-kernel';
import type { NewChoice, NewHost } from '../new/new-menu.js';
import type { LoamPalette, PaletteFailure, PaletteResult } from './palette.js';

/** What the host reads of the shell. */
interface PaletteShell extends NewHost {
	readonly kernel: LoamKernel | null;
	readonly palette: LoamPalette;
	openTasks?(): Promise<void> | void;
	copyForAgent(): Promise<void>;
}

/**
 * A row that is not a plain command: a document or an app to open, a setting to show, what New creates, the inbox, the builder,
 * background tasks, a line to copy for an agent (D262), a command run as a background task (Mail step F8e, §9.1), or a
 * command that needs input, which the palette's input prompt asks for (7.1).
 */
type Row =
	| { document: string }
	| { app: string }
	| { setting: string }
	| { item: NewChoice }
	| { inbox: true }
	| { builder: true }
	| { taskPanel: true }
	| { task: string }
	| { copy: true }
	| { input: string };

/** The "Open inbox" row's name, no command's (a command's name has no colon). */
const OPEN_INBOX = 'inbox:open';
/** The "Open builder" row's name, no command's (phase 8's Trial B). */
const OPEN_BUILDER = 'builder:open';
/** The "Open background tasks" row's name, no command's (Mail step F8e, §9.1). */
const OPEN_TASKS = 'tasks:open';

/** The "Copy for an agent" row's name, no command's (D262). */
const COPY_HERE = 'here:copy';

/** Whether a query asks for "Copy for an agent": its first word at least, never "cop", which starts "copilot" too. */
const asksCopy = (query: string): boolean => {
	const wanted = query.trim().toLowerCase();
	return wanted.length > 3 && 'copy for an agent'.startsWith(wanted);
};

/** Whether a query asks for the inbox: a part of "Open inbox", or a word for what it holds. */
const asksInbox = (query: string): boolean => {
	const wanted = query.trim().toLowerCase();
	return wanted.length > 1 && ('open inbox'.includes(wanted) || /inbox|notif|notice/.test(wanted));
};

/**
 * Whether a query asks for the builder, a part of "Open builder" or a word for what it holds: phase 8's Trial B found
 * New's App the only way back to an app being built.
 */
const asksBuilder = (query: string): boolean => {
	const wanted = query.trim().toLowerCase();
	// A start of its name, never any two letters of it: "de" is the start of a document command, not the builder.
	return (
		wanted.length > 1 &&
		('open builder'.startsWith(wanted) ||
			'builder'.startsWith(wanted) ||
			/build|\bapps\b/.test(wanted))
	);
};

/** Whether a query explicitly asks for the background tasks panel (promoted above app commands). */
const asksBackgroundTasks = (query: string): boolean => {
	const wanted = query.trim().toLowerCase();
	if (wanted.length < 2 || /^(open|tasks?)$/.test(wanted)) return false;
	return (
		/\b(background|running)\s*tasks?\b/.test(wanted) ||
		(wanted.includes('background') && 'open background tasks'.includes(wanted))
	);
};

/** Whether a general query mentions task/plural (offered after direct app command matches). */
const asksTasksWord = (query: string): boolean => {
	const wanted = query.trim().toLowerCase();
	return wanted.length > 1 && /\btasks?\b/.test(wanted);
};

export class ShellPalette {
	readonly #shell: PaletteShell;
	readonly #define: () => Promise<void>;
	#palette: Promise<LoamPalette | null> | null = null;

	/** `define` is the shell's `definePalette`, so this chunk shares no module with first paint. */
	constructor(shell: PaletteShell, define: () => Promise<void>) {
		this.#shell = shell;
		this.#define = define;
	}

	/** Load and define the palette once, and give it its host. */
	prepare(): Promise<LoamPalette | null> {
		this.#palette ??= this.#define()
			.then(() => {
				const { palette, kernel } = this.#shell;
				if (!palette || !kernel) {
					// Not rendered yet: try again on the next call rather than keep the miss.
					this.#palette = null;
					return null;
				}
				palette.host = {
					search: (query) => this.#search(query),
					run: (name) => this.#run(name),
					close: () => void kernel.call('palette-close'),
				};
				return palette;
			})
			.catch((cause: unknown) => {
				// Clear cached rejection so a subsequent prepare()/show() retries definePalette() (#3109).
				this.#palette = null;
				throw cause;
			});
		return this.#palette;
	}

	/** Open it with `query`, once the shell has rendered it. */
	async show(query: string): Promise<void> {
		let palette = await this.prepare();
		// The shell may not have rendered its palette yet; `prepare` forgets a miss, so retry.
		for (let attempt = 0; attempt < 60 && !palette; attempt++) {
			await new Promise((resolve) => requestAnimationFrame(resolve));
			palette = await this.prepare();
		}
		await palette?.open(query);
	}

	/** The rows of the last search that are not commands, by their names. */
	#rows = new Map<string, Row>();
	#searches = 0;

	async #search(query: string): Promise<PaletteResult[]> {
		const kernel = this.#shell.kernel;
		const search = ++this.#searches;
		const [result, made] = await Promise.all([
			kernel?.call<{ items: PaletteItem[] }>('palette-search', { query, limit: 20 }),
			/^\s*new\b/i.test(query) && kernel
				? import('../new/new-menu.js').then(({ readNew }) => readNew(kernel))
				: undefined,
		]);
		// The palette shows no rows but the last search's, so an earlier one that ends late leaves them as they are.
		if (search !== this.#searches) return [];
		this.#rows = new Map();
		// `new note` lists New's items whose names hold the rest of the query.
		const rest = query
			.replace(/^\s*new\b/i, '')
			.trim()
			.toLowerCase();
		const rows: PaletteResult[] = (made ?? [])
			.filter((item) => `${item.of ?? ''} ${item.title}`.toLowerCase().includes(rest))
			.map((item) => {
				// The same in every search, so a row on its way out never makes another.
				const name = `new:${item.kind === 'creator' ? `${item.instance}:${item.command}` : `${item.type}:${item.template}`}`;
				this.#rows.set(name, { item });
				return {
					name,
					title: `New: ${item.apart ?? item.title}`,
					description:
						item.kind === 'creator'
							? `Runs ${item.command}`
							: `Creates a document${item.into ? ` in ${item.into}` : ''}`,
					disabled: false,
				};
			});
		if (asksInbox(query)) {
			this.#rows.set(OPEN_INBOX, { inbox: true });
			rows.unshift({
				name: OPEN_INBOX,
				title: 'Open inbox',
				description: 'Your notices, and what is waiting for you',
				disabled: false,
			});
		}
		if (asksCopy(query)) {
			this.#rows.set(COPY_HERE, { copy: true });
			rows.unshift({
				name: COPY_HERE,
				title: 'Copy for an agent',
				description: 'One line to paste, which tells an agent what is open here and how to find it',
				disabled: false,
			});
		}
		if (asksBuilder(query)) {
			this.#rows.set(OPEN_BUILDER, { builder: true });
			rows.unshift({
				name: OPEN_BUILDER,
				title: 'Open builder',
				description: 'The apps you build: check, preview, publish and export them',
				disabled: false,
			});
		}
		const promoteTasks = asksBackgroundTasks(query);
		const appendTasks = !promoteTasks && asksTasksWord(query);
		const openTasksRow: PaletteResult = {
			name: OPEN_TASKS,
			title: 'Open background tasks',
			description: 'Running and recent background tasks',
			disabled: false,
		};
		if (promoteTasks) {
			this.#rows.set(OPEN_TASKS, { taskPanel: true });
			rows.unshift(openTasksRow);
		}
		if (!result?.success) {
			if (appendTasks) {
				this.#rows.set(OPEN_TASKS, { taskPanel: true });
				rows.push(openTasksRow);
			}
			return rows;
		}
		// The rows' flags from the commands as they are now: stage B adds more.
		const commands = new Map<string, CommandSummary>(
			kernel?.listCommands().map((command) => [command.name, command])
		);
		for (const item of (result.data as { items: PaletteItem[] }).items) {
			if (item.kind === 'setting') {
				this.#rows.set(item.name, { setting: item.name });
				rows.push({
					name: item.name,
					...(item.title !== undefined ? { title: item.title } : {}),
					// Where it lives, so two keys of one title read apart: "Setting of Hello: …".
					description: `Setting of ${item.app ?? 'the shell'}: ${item.description}`,
					disabled: false,
				});
				continue;
			}
			if (item.kind === 'document' || item.kind === 'app') {
				// An app's instance may be a command's name, so its row has a name of its own.
				const name = item.kind === 'app' ? `app:${item.name}` : item.name;
				this.#rows.set(name, item.kind === 'app' ? { app: item.name } : { document: item.name });
				rows.push({
					name,
					...(item.title !== undefined ? { title: item.title } : {}),
					description: item.description,
					disabled: item.disabled === true,
				});
				continue;
			}
			if (item.kind === 'pack-command') {
				this.#rows.set(item.name, { input: item.name });
				rows.push({
					name: item.name,
					...(item.title !== undefined ? { title: item.title } : {}),
					description: item.app ? `${item.app}: ${item.description}` : item.description,
					disabled: false,
				});
				continue;
			}
			const summary = commands.get(item.name);
			const description = item.app ? `${item.app}: ${item.description}` : item.description;
			// A command whose catalog says `task: 'required'` has only Run as a task (Mail step F8e, §9.1).
			if (summary?.task === 'required') {
				const taskRow = `task:${item.name}`;
				this.#rows.set(taskRow, { task: item.name });
				rows.push({
					name: taskRow,
					title: `${item.title ?? item.name} — Run as a task`,
					description: `Run as a background task · ${description}`,
					disabled: false,
				});
				continue;
			}
			// A command that needs input asks for it in the palette's prompt (7.1), never disabled.
			if (summary?.needsInput === true) this.#rows.set(item.name, { input: item.name });
			rows.push({
				name: item.name,
				...(item.title !== undefined ? { title: item.title } : {}),
				// Each names its app (A-P0-1), as a setting's row does.
				description,
				disabled: false,
				...(summary?.keybinding !== undefined ? { keybinding: summary.keybinding } : {}),
			});
			// A command whose catalog says `task: 'optional'` gets a second action beside running it (Mail step F8e, §9.1).
			if (summary?.task === 'optional') {
				const taskRow = `task:${item.name}`;
				this.#rows.set(taskRow, { task: item.name });
				rows.push({
					name: taskRow,
					title: `${item.title ?? item.name} — Run as a task`,
					description: `Run as a background task · ${description}`,
					disabled: false,
				});
			}
		}
		if (appendTasks) {
			this.#rows.set(OPEN_TASKS, { taskPanel: true });
			rows.push(openTasksRow);
		}
		return rows;
	}

	async #run(name: string): Promise<PaletteFailure | null> {
		const kernel = this.#shell.kernel;
		if (!kernel) return null;
		const row = this.#rows.get(name);
		if (row && 'copy' in row) {
			const copied = this.#shell.copyForAgent();
			await kernel.call('palette-close');
			await copied;
			return null;
		}
		if (row && 'item' in row) {
			// Before anything is waited for: it is made as whoever chose it, and where they were.
			const call = kernel.personCall();
			const at = call<{ scope: ScopeV1 }>('scope-get');
			const { runNew } = await import('../new/new-menu.js');
			// The palette closes first, so focus can go to the new editor (7).
			await call('palette-close');
			await runNew(this.#shell, row.item, call, at);
			return null;
		}
		if (row && 'taskPanel' in row) {
			await kernel.call('palette-close');
			await this.#shell.openTasks?.();
			return null;
		}
		const shellKey = SHELL_KEY_ACTIONS.some((action) => action === name);
		if (shellKey) await kernel.call('palette-close');
		const result = !row
			? await kernel.call(name, {})
			: 'input' in row
				? // The input prompt opens in the slot, which closes the palette as it shows (7.1).
					await kernel.call('palette-run', { command: row.input })
				: 'task' in row
					? await kernel.call('palette-run', { command: row.task, asTask: true })
					: 'inbox' in row
						? await kernel.call('section-open', { section: 'inbox' })
						: 'builder' in row
							? await kernel.call('section-open', { section: 'builder' })
							: 'setting' in row
								? await kernel.call('section-open', { section: 'settings', target: row.setting })
								: 'app' in row
									? await kernel.call('app-open', { instance: row.app })
									: await kernel.call('document-open', { document: row.document, preview: false });
		if (!result.success) {
			if (shellKey) {
				await kernel.call('toast-show', {
					message: (result.error?.message ?? `${name} failed`).slice(0, 200),
					tone: 'warning',
				});
				return null;
			}
			return {
				message: result.error?.message ?? `${name} failed`,
				...(result.error?.suggestion !== undefined ? { suggestion: result.error.suggestion } : {}),
			};
		}
		if (!shellKey && name !== 'palette-close' && name !== 'palette-open')
			await kernel.call('palette-close');
		return null;
	}
}

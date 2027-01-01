/**
 * @fileoverview Which key an app uses (app keys amendment, 6 and 7): the keys in the password store, and a file in the host's
 * state with their dates and what is written down for each app. The file holds no key.
 *
 * Loam never moves an app to another company by itself. So the first pick for a trusted app is written down as a person's
 * choice is, and nothing that happens to a key afterwards changes it.
 */

import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { asKeyError, IN_SETTINGS, KeyError, storeError } from './errors.js';
import type { PasswordStore } from './password-store.js';
import { MODEL_SERVICES, type ModelServiceId, modelService } from './services.js';

/** An app that asks for a key, as its manifest and the deployment have it. */
export interface KeyApp {
	readonly instance: string;
	/** The app's own id: what is written down for one app does not count for another that takes its instance's name. */
	readonly app: string;
	readonly services: readonly ModelServiceId[];
	readonly use: string;
	/** The deployment's word. */
	readonly trusted: boolean;
	/** Whether the host starts its server, which is how a server gets its token. */
	readonly lent: boolean;
}

/** What the shell shows (5.1). */
export interface KeysV1 {
	version: 1;
	services: Array<{ id: ModelServiceId; title: string; saved: string | null; checked: boolean }>;
	apps: Array<{
		instance: string;
		services: ModelServiceId[];
		use: string;
		uses: ModelServiceId | null;
		/** Loam's own first pick, which no person has chosen or confirmed. */
		picked: boolean;
		lent: boolean;
	}>;
}

interface Written {
	version: 1;
	keys: Partial<Record<ModelServiceId, { saved: string; checked: boolean }>>;
	apps: Record<string, { app: string; uses: ModelServiceId | null; picked?: true }>;
}

const SERVICES = Object.keys(MODEL_SERVICES) as ModelServiceId[];
/** How long a key stays in this process, so that one a person removes elsewhere is soon gone here. */
const HELD_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** The file's content if this wrote it. */
function writtenIn(value: unknown): Written | undefined {
	if (!isRecord(value) || value.version !== 1 || !isRecord(value.keys) || !isRecord(value.apps))
		return;
	const keys = Object.entries(value.keys).every(
		([id, key]) =>
			modelService(id) &&
			isRecord(key) &&
			typeof key.saved === 'string' &&
			typeof key.checked === 'boolean'
	);
	const apps = Object.values(value.apps).every(
		(entry) =>
			isRecord(entry) &&
			typeof entry.app === 'string' &&
			(entry.uses === null || modelService(entry.uses) !== undefined) &&
			(entry.picked === undefined || entry.picked === true)
	);
	return keys && apps ? (value as unknown as Written) : undefined;
}

/** For a failure after the store has done its part, which a person has to hear first. */
const though =
	(done: string) =>
	(error: unknown): never => {
		const { code, message, suggestion } = asKeyError(error);
		throw new KeyError(code, `${done} ${message}`, suggestion);
	};

interface Held {
	readonly at: number;
	readonly keys: Promise<Map<string, string>>;
}

export interface KeyBookOptions {
	readonly store: PasswordStore;
	/** The store's name for this host's keys: `loam-keys`, and another for a trial (7). */
	readonly name: string;
	/** The file in the host's own state. */
	readonly file: string;
	readonly apps: readonly KeyApp[];
	readonly now?: () => number;
}

export class KeyBook {
	readonly #options: KeyBookOptions;
	#held: Held | undefined;
	/** One change at a time, so that none is lost between reading the file and writing it. */
	#last: Promise<unknown> = Promise.resolve();
	/** By instance, how many choices were made for it: one that waits for the store must not undo a later one. */
	#choices = new Map<string, number>();
	/** In request order, only while a save is pending. */
	#saving = new Set<{ service: ModelServiceId; key: string }>();

	constructor(options: KeyBookOptions) {
		this.#options = options;
	}

	get #now() {
		return (this.#options.now ?? Date.now)();
	}

	/** A look at the keys there are. Several requests at once wait for one. */
	#look(): Held {
		if (!this.#held || this.#now - this.#held.at >= HELD_MS) {
			const { store, name } = this.#options;
			const held: Held = {
				at: this.#now,
				keys: store.read(name, SERVICES).catch(() => {
					if (this.#held === held) this.#held = undefined;
					throw storeError(store, 'let Loam read the key');
				}),
			};
			// Whoever waits for it hears of a failure. Nobody may be waiting any more.
			held.keys.catch(() => {});
			this.#held = held;
		}
		return this.#held;
	}

	/** Look in the store again, after a service refused the key that this holds. */
	forget(): void {
		this.#held = undefined;
	}

	/**
	 * What is written down. Of a file that is damaged a copy is put aside, and then every app has none until the person
	 * chooses again: taken for empty, it would give a reviewed app a key again that the person had taken from it. So it stays
	 * where it is until the new one takes its place.
	 */
	async #read(): Promise<Written> {
		const { file, apps } = this.#options;
		const none: Written = { version: 1, keys: {}, apps: {} };
		let text: string;
		try {
			text = await readFile(file, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return none;
			throw this.#noFile('read');
		}
		try {
			const written = writtenIn(JSON.parse(text));
			if (written) return written;
		} catch {}
		for (const { instance, app } of apps) none.apps[instance] = { app, uses: null };
		await copyFile(file, `${file}.damaged`).catch(() => {
			throw this.#noFile('read');
		});
		await this.#write(none);
		return none;
	}

	#noFile = (what: 'read' | 'write') =>
		new KeyError(
			'KEY_UNREADABLE',
			`Loam could not ${what} its list of which app uses which key.`,
			`Close any program that has ${this.#options.file} open, and try again.`
		);

	async #write(written: Written): Promise<void> {
		const { file } = this.#options;
		const next = `${file}.${randomBytes(6).toString('hex')}`;
		try {
			await mkdir(dirname(file), { recursive: true, mode: 0o700 });
			await writeFile(next, `${JSON.stringify(written, null, '\t')}\n`, {
				mode: 0o600,
				flag: 'wx',
			});
			await rename(next, file);
		} catch {
			await rm(next, { force: true }).catch(() => {});
			throw this.#noFile('write');
		}
	}

	/** Reads what is written down, lets `change` work on it, and writes it if that made a difference. One at a time. */
	#change(change: (written: Written) => void): Promise<Written> {
		const turn = this.#last.then(async () => {
			const written = await this.#read();
			const before = JSON.stringify(written);
			change(written);
			if (JSON.stringify(written) !== before) await this.#write(written);
			return written;
		});
		this.#last = turn.catch(() => {});
		return turn;
	}

	/** What is written down, brought up to date with the store: a key without a date, and each trusted app's first pick. */
	async #settled(
		change?: (written: Written, keys: ReadonlyMap<string, string>) => void
	): Promise<{ written: Written; keys: Map<string, string> }> {
		for (;;) {
			// Before the turn, so that a store that waits for the person holds up nobody who takes a key away.
			const held = this.#look();
			const keys = await held.keys;
			let current = true;
			const written = await this.#change((written) => {
				// A key was saved or removed meanwhile, so this look is an old one.
				current = this.#held === held;
				if (!current) return;
				change?.(written, keys);
				this.#settle(written, keys);
			});
			if (current) return { written, keys };
		}
	}

	#settle(written: Written, keys: Map<string, string>): void {
		for (const id of SERVICES) {
			if (keys.has(id))
				written.keys[id] ??= { saved: new Date(this.#now).toISOString(), checked: false };
			else delete written.keys[id];
		}
		const first = [...keys.keys()]
			.map((id) => id as ModelServiceId)
			.sort((a, b) => (written.keys[a]?.saved ?? '').localeCompare(written.keys[b]?.saved ?? ''));
		for (const app of this.#options.apps) {
			if (!app.trusted || !app.lent || this.#writtenFor(app, written)) continue;
			const uses = first.find((id) => app.services.includes(id));
			if (uses) written.apps[app.instance] = { app: app.app, uses, picked: true };
		}
	}

	/** What is written down for `app`, while its instance is that app and it still works with the service. */
	#writtenFor(app: KeyApp, written: Written) {
		const entry = Object.hasOwn(written.apps, app.instance)
			? written.apps[app.instance]
			: undefined;
		if (entry?.app !== app.app) return;
		return entry.uses === null || app.services.includes(entry.uses) ? entry : undefined;
	}

	async list(): Promise<KeysV1> {
		const { written, keys } = await this.#settled();
		return this.#listed(written, keys);
	}

	#listed(written: Written, keys: { has(id: string): boolean }): KeysV1 {
		return {
			version: 1,
			services: SERVICES.map((id) => ({
				id,
				title: MODEL_SERVICES[id].title,
				saved: written.keys[id]?.saved ?? null,
				checked: written.keys[id]?.checked ?? false,
			})),
			apps: this.#options.apps.map((app) => {
				const entry = app.lent ? this.#writtenFor(app, written) : undefined;
				const uses = entry?.uses && keys.has(entry.uses) ? entry.uses : null;
				return {
					instance: app.instance,
					services: [...app.services],
					use: app.use,
					uses,
					picked: uses !== null && entry?.picked === true,
					lent: app.lent,
				};
			}),
		};
	}

	/** A person's choice for one app. */
	async choose(instance: string, uses: ModelServiceId | null): Promise<KeysV1> {
		const app = this.#options.apps.find((each) => each.instance === instance);
		if (!app)
			throw new KeyError('REQUEST_NOT_ALLOWED', 'No app of that name asks for a key.', IN_SETTINGS);
		const choice = (this.#choices.get(instance) ?? 0) + 1;
		this.#choices.set(instance, choice);
		if (uses === null) {
			// Whatever the store does: a key can always be taken from an app.
			const written = await this.#change((written) => {
				written.apps[instance] = { app: app.app, uses: null };
			});
			return this.#listed(written, new Map(Object.entries(written.keys)));
		}
		if (!app.lent)
			throw new KeyError(
				'REQUEST_NOT_ALLOWED',
				'This app runs outside Loam, so it can’t use a key here.',
				'Give it a key in its own settings.'
			);
		if (!app.services.includes(uses))
			throw new KeyError(
				'KEY_NOT_FOR_SERVICE',
				`This app does not work with ${MODEL_SERVICES[uses].title}.`,
				'Choose one of the services it names.'
			);
		const { written, keys } = await this.#settled((written, keys) => {
			if (this.#choices.get(instance) !== choice) return;
			// Here, where nothing can remove it any more before the choice is written.
			if (!keys.has(uses))
				throw new KeyError(
					'KEY_MISSING',
					`There is no ${MODEL_SERVICES[uses].title} key.`,
					'Add the key first.'
				);
			written.apps[instance] = { app: app.app, uses };
		});
		return this.#listed(written, keys);
	}

	/** Keeps `key`, in place of one that was there. */
	async save(service: ModelServiceId, key: string, checked: boolean): Promise<void> {
		const { store, name } = this.#options;
		// First, so that a file that can't be read leaves the store as it was.
		await this.#change(() => {});
		const save = { service, key };
		this.#saving.add(save);
		try {
			try {
				await store.write(name, service, key);
			} catch {
				throw storeError(store, 'keep the key');
			} finally {
				this.forget();
			}
			// The store distinguishes different keys. For repeat saves of one value, the
			// later successful request wins even if the store acknowledges it first.
			if (!this.#saving.has(save)) return;
			for (const earlier of this.#saving) {
				if (earlier === save) break;
				if (earlier.service === service && earlier.key === key) this.#saving.delete(earlier);
			}
			await this.#settled((written, keys) => {
				if (!this.#saving.has(save) || keys.get(service) !== key) return;
				written.keys[service] = { saved: new Date(this.#now).toISOString(), checked };
			}).catch(though(`The ${MODEL_SERVICES[service].title} key is saved.`));
		} finally {
			this.#saving.delete(save);
		}
	}

	/** Takes the key out of the store, and only then says that it is gone. */
	async remove(service: ModelServiceId): Promise<KeysV1> {
		const { store, name } = this.#options;
		const { title } = MODEL_SERVICES[service];
		try {
			await store.remove(name, service);
		} catch {
			throw storeError(store, `remove the ${title} key`);
		} finally {
			this.forget();
		}
		return this.list().catch(though(`The ${title} key is removed.`));
	}

	/** The service `instance` uses now, or why it has none. */
	async uses(instance: string): Promise<{ service: ModelServiceId; key: string }> {
		const app = this.#options.apps.find((each) => each.instance === instance);
		const { written, keys } = await this.#settled();
		const chosen = app && this.#writtenFor(app, written);
		const key = chosen?.uses && keys.get(chosen.uses);
		if (chosen?.uses && key) return { service: chosen.uses, key };
		const titles = (app?.services ?? []).map((id) => MODEL_SERVICES[id].title);
		const any = new Intl.ListFormat('en', { type: 'disjunction' }).format(titles);
		if (chosen?.uses)
			throw new KeyError(
				'KEY_MISSING',
				`The ${MODEL_SERVICES[chosen.uses].title} key this app used is gone.`,
				`Add it again, or choose another for this app. ${IN_SETTINGS}`
			);
		if (chosen || app?.services.some((id) => keys.has(id)))
			throw new KeyError(
				'KEY_OFF',
				'No key is chosen for this app.',
				`Choose one for it. ${IN_SETTINGS}`
			);
		throw new KeyError(
			'KEY_MISSING',
			`This app needs a key from ${any}.`,
			`Add one. ${IN_SETTINGS}`
		);
	}
}

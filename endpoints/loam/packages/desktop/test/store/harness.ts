/**
 * P6-D8's transport to the real Rust store (phase 6 specification, 10.5, "Conformance and tests"): `store_harness`,
 * the store's own request handlers served over stdio, one JSON line each. `setup.ts` builds it once; each harness is
 * one process over one store directory, as one app is, and answers in the order it is asked.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { inject } from 'vitest';
import './setup.js';

/** The harness binary `setup.ts` built. */
export function harnessPath(): string {
	const path = inject('storeHarness');
	if (!path)
		throw new Error('store_harness was not built: run this suite with vitest.store.config.ts');
	return path;
}

/** One `store_harness` process over `dir`, with Tauri's `invoke` shape: a refusal rejects with the IPC's error value. */
export class StoreHarness {
	readonly dir: string;
	readonly stderr: string[] = [];
	private readonly child: ChildProcess;
	private readonly waiting = new Map<
		number,
		{ resolve(value: unknown): void; reject(error: unknown): void }
	>();
	private next = 0;
	private readonly exited: Promise<void>;

	private constructor(dir: string) {
		this.dir = dir;
		this.child = spawn(harnessPath(), [dir], { stdio: ['pipe', 'pipe', 'pipe'] });
		createInterface({ input: this.child.stdout as NodeJS.ReadableStream }).on('line', (line) => {
			const answer = JSON.parse(line) as { id: number; ok?: unknown; error?: unknown };
			const waiting = this.waiting.get(answer.id);
			this.waiting.delete(answer.id);
			if ('error' in answer) waiting?.reject(answer.error);
			else waiting?.resolve(answer.ok);
		});
		createInterface({ input: this.child.stderr as NodeJS.ReadableStream }).on('line', (line) =>
			this.stderr.push(line)
		);
		this.exited = new Promise((resolve) => this.child.once('exit', () => resolve()));
		void this.exited.then(() => {
			for (const waiting of this.waiting.values())
				waiting.reject(new Error('store_harness exited'));
			this.waiting.clear();
		});
	}

	/** A harness over `dir`, or a new empty directory. */
	static start(dir = mkdtempSync(join(tmpdir(), 'loam-store-'))): StoreHarness {
		return new StoreHarness(dir);
	}

	private send(message: Record<string, unknown>): Promise<unknown> {
		const id = ++this.next;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			this.child.stdin?.write(`${JSON.stringify({ id, ...message })}\n`);
		});
	}

	/** As Tauri's `invoke` calls one of the four commands. */
	readonly invoke = (command: string, args: Record<string, unknown>): Promise<unknown> =>
		this.send({ command, body: args });

	/** The main webview started a page load: the lease ends. */
	pageLoad(): Promise<unknown> {
		return this.send({ pageLoad: true });
	}

	/** Stops the process, which checkpoints and closes the file. */
	async close(): Promise<void> {
		this.child.stdin?.end();
		await this.exited;
	}

	/** Kills the process at once, as a crash ends the app: nothing is checkpointed or closed. */
	async kill(): Promise<void> {
		this.child.kill('SIGKILL');
		await this.exited;
	}

	/** Stops the process and deletes its directory. */
	async dispose(): Promise<void> {
		await this.close();
		rmSync(this.dir, { recursive: true, force: true });
	}
}

/** `store_open`, then the zero-count `commit` a new profile's first page load sends: the file `ready`, and its lease. */
export async function readyLease(harness: StoreHarness): Promise<string> {
	const opened = (await harness.invoke('store_open', {})) as { lease: string };
	await harness.invoke('store_move', {
		lease: opened.lease,
		step: { commit: { counts: { records: {}, journal: 0 } } },
	});
	return opened.lease;
}

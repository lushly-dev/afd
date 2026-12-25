import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JournalRecord } from './journal.js';
import { FileJournalSink } from './journal-file.js';

const disk = vi.hoisted(() => ({ full: false }));

/** A disk that fills up part-way through one write: some bytes land, then the write fails. */
vi.mock('node:fs/promises', async (importOriginal) => {
	const real = await importOriginal<typeof import('node:fs/promises')>();
	return {
		...real,
		appendFile: async (path: string, text: string) => {
			if (!disk.full) return real.appendFile(path, text, 'utf8');
			disk.full = false;
			await real.appendFile(path, text.slice(0, 20), 'utf8');
			throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
		},
	};
});

const record = (command: string) =>
	({
		timestamp: '2026-01-01T00:00:00.000Z',
		command,
		input: {},
		contextDigest: { hash: 'none' },
		result: { success: true },
		durationMs: 1,
	}) as unknown as JournalRecord;

describe('a journal append that fails part-way', () => {
	let dir: string;
	let path: string;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'afd-journal-'));
		path = join(dir, 'journal.jsonl');
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it('control: a new sink drops the partial line', async () => {
		const sink = new FileJournalSink(path);
		await sink.append(record('first'));
		disk.full = true;
		await expect(sink.append(record('second'))).rejects.toThrow('no space left');
		const next = new FileJournalSink(path);
		await next.append(record('third'));
		expect((await next.read()).map((entry) => entry.command)).toEqual(['first', 'third']);
	});

	it('does not spoil the next append of the same sink', async () => {
		const sink = new FileJournalSink(path);
		await sink.append(record('first'));
		disk.full = true;
		await expect(sink.append(record('second'))).rejects.toThrow('no space left');
		await sink.append(record('third'));
		const lines = (await readFile(path, 'utf8')).trim().split('\n');
		expect(lines.length).toBe(2);
		const read = await sink.read().catch((error: Error) => `unreadable: ${error.name}`);
		expect(read, 'the journal can no longer be read').not.toBe('unreadable: SyntaxError');
		expect((await sink.read()).map((entry) => [entry.seq, entry.command])).toEqual([
			[1, 'first'],
			[2, 'third'],
		]);
	});
});

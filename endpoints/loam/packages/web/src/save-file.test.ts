/** `context.files.save` on the desktop (D275): what reaches the host, and what an app hears of its answer. */
import { describe, expect, it, vi } from 'vitest';
import { FILE_MAX_BYTES, saveFile } from './save-file.js';

const page = {} as Document;
const fileOf = (name: string, bytes = new Uint8Array([1, 2, 3])) => ({
	name,
	read: vi.fn(async () => bytes),
});

describe('saveFile on the desktop', () => {
	it('sends the bytes as they are, with the name as a header, and says whether the person saved it', async () => {
		for (const saved of [true, false]) {
			const invoke = vi.fn(async () => saved);
			const file = fileOf('Résumé \u202e/x\r\n.pdf');
			expect(await saveFile(file, true, invoke, page)).toEqual({ success: true, data: { saved } });
			expect(invoke.mock.calls).toEqual([
				[
					'file_save',
					new Uint8Array([1, 2, 3]),
					{ headers: { 'Loam-File-Name': 'R%C3%A9sum%C3%A9%20%E2%80%AE%2Fx%0D%0A.pdf' } },
				],
			]);
		}
	});

	it('sends any name a stranger can write, cut in the middle when it is very long', async () => {
		const invoke = vi.fn(async (_command: string, _args: unknown, _options?: unknown) => true);
		// Half of a pair of surrogates cannot be encoded, and a cut can make one.
		await saveFile(fileOf(`\ud800${'😀'.repeat(400)}.pdf`), true, invoke, page);
		const sent = invoke.mock.calls[0]?.[2] as { headers: Record<string, string> } | undefined;
		const name = decodeURIComponent(sent?.headers['Loam-File-Name'] ?? '');
		expect(name).toHaveLength(600);
		expect(name.endsWith('😀.pdf')).toBe(true);
	});

	it('reads and asks nothing when no click asked for the file', async () => {
		const invoke = vi.fn();
		const file = fileOf('a.txt');
		const answer = await saveFile(file, false, invoke, page);
		expect(answer.error?.code).toBe('FILE_SAVE_NOT_ASKED');
		expect(file.read).not.toHaveBeenCalled();
		expect(invoke).not.toHaveBeenCalled();
	});

	it('never sends the host more than it takes', async () => {
		const invoke = vi.fn();
		const large = fileOf('a.bin', new Uint8Array(FILE_MAX_BYTES + 1));
		const answer = await saveFile(large, true, invoke, page);
		expect(answer.error).toMatchObject({
			code: 'FILE_TOO_LARGE',
			message: expect.stringContaining('64 MiB'),
		});
		expect(invoke).not.toHaveBeenCalled();
	});

	it("gives the host's refusal with what to do, and any other failure as Loam's own", async () => {
		for (const [cause, code] of [
			['FILE_SAVE_BUSY', 'FILE_SAVE_BUSY'],
			['FILE_TOO_LARGE', 'FILE_TOO_LARGE'],
			['FILE_SAVE_FAILED', 'FILE_SAVE_FAILED'],
			['DESKTOP_ORIGIN_REFUSED', 'FILE_SAVE_UNAVAILABLE'],
			['toString', 'FILE_SAVE_UNAVAILABLE'],
			[new TypeError('gone'), 'FILE_SAVE_UNAVAILABLE'],
		] as const) {
			const answer = await saveFile(fileOf('a.txt'), true, () => Promise.reject(cause), page);
			expect(answer.error, String(cause)).toMatchObject({ code, suggestion: expect.any(String) });
		}
	});

	it("rejects with what the app's own read rejects with", async () => {
		const gone = new Error('the message is gone');
		const file = { name: 'a.txt', read: () => Promise.reject(gone) };
		await expect(saveFile(file, true, vi.fn(), page)).rejects.toBe(gone);
	});
});

import { fileURLToPath } from 'node:url';
import { readAppManifest } from '@lushly-dev/loam-cli';
import { createAppTestKernel } from '@lushly-dev/loam-testing';
import { expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const boot = async () =>
	createAppTestKernel({
		manifest: await readAppManifest(ROOT, 'manifests/native.toml'),
		definition: () => import('../src/native.js'),
	});
type Kernel = Awaited<ReturnType<typeof boot>>['kernel'];

const greet = async (kernel: Kernel, name: string) => {
	const result = await kernel.call('hello-greet', { name });
	if (!result.undoCommand) throw new Error('hello-greet returned no undo');
	return () => kernel.call(result.undoCommand as string, result.undoArgs);
};
const names = async (kernel: Kernel) =>
	(await kernel.call<{ guests: Array<{ name: string }> }>('hello-guests')).data?.guests.map(
		(guest) => guest.name
	);

it('undoing a first greeting takes the visitor out of the guest book', async () => {
	const { kernel } = await boot();
	const undo = await greet(kernel, 'Ada');
	await undo();
	expect(await names(kernel)).toEqual([]);
});

it('undoing a repeat greeting keeps the visitor the first one added', async () => {
	const { kernel } = await boot();
	await greet(kernel, 'Ada');
	const undoSecond = await greet(kernel, 'Ada');
	await undoSecond();
	expect(await names(kernel)).toEqual(['Ada']);
});

it.each([{ grants: ['store', 'clock'] }, { grants: ['store'] }])(
	'undoing a repeat greeting puts the first time back, and replays (grants $grants)',
	async ({ grants }) => {
		const { kernel, replay } = await createAppTestKernel({
			manifest: await readAppManifest(ROOT, 'manifests/native.toml'),
			definition: () => import('../src/native.js'),
			grants,
		});
		const guests = async () =>
			(await kernel.call<{ guests: Array<{ name: string; at: number | null }> }>('hello-guests'))
				.data?.guests;
		await greet(kernel, 'Ada');
		const first = await guests();
		const undoSecond = await greet(kernel, 'Ada');
		// Without the clock grant neither greeting has a time.
		if (grants.includes('clock')) expect(await guests()).not.toEqual(first);
		expect((await undoSecond()).success).toBe(true);
		expect(await guests()).toEqual(first);
		const { report } = await replay();
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
	}
);

/**
 * #5670, part 1: one installed plugin's manifest has a key this Loam does not know, as after going back to an older
 * Loam. The real app starts with the other plugin and the model provider, `loam-desktop plugin list` names the one left
 * out and why, and once its manifest can be read it is back as the person left it: open, with its experiment on.
 */
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginPack } from '@lushly-dev/loam-cli';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { binary, type Desktop, LOAM, openDesktop, packApp } from './harness';

const EXPERIMENT = 'hello.inspector-v2';
const PROVIDER = { id: 'local', kind: 'openai-compatible', model: 'synthetic' };

let scratch = '';
let data = '';
let manifestPath = '';
let readable = '';
let desktop: Desktop | undefined;

function plugin(...args: string[]) {
	return spawnSync(binary(), ['plugin', ...args], {
		encoding: 'utf8',
		timeout: 120_000,
		env: {
			...process.env,
			LOAM_DESKTOP_DATA_DIR: data,
			LOAM_TEST_SERVICE_DIR: process.env.LOAM_TEST_SERVICE_DIR || join(data, 'test-services'),
		},
	});
}

/** Packs `app` alone in a plugin of its name, and installs it. */
async function install(id: string, app: string) {
	const source = join(scratch, id);
	await mkdir(join(source, 'apps'), { recursive: true });
	await cp(app, join(source, 'apps', id), { recursive: true });
	await writeFile(
		join(source, 'loam-plugin.toml'),
		`plugin_manifest_version = 1

[plugin]
id = "${id}"
title = "${id === 'hello' ? 'Hello' : 'Notes'}"
version = "0.1.0"
description = "A synthetic plugin."

[[apps]]
id = "${id}"
path = "apps/${id}"
`
	);
	const packed = await pluginPack({ dir: source, out: join(scratch, `${id}.loam-plugin`) });
	if (!packed.out) throw new Error(JSON.stringify(packed.report.refusals));
	const installed = plugin('install', packed.out, '--yes', '--json');
	expect(installed.status, installed.stdout + installed.stderr).toBe(0);
}

const saved = () => readFile(join(data, 'desktop-state.json'), 'utf8');

async function shown(running: Desktop) {
	const apps = await running.call('app-list');
	const experiments = await running.call('experiment-list');
	const providers = await running.call('copilot-provider-list');
	const listed = apps.data as { apps: { instance: string }[]; active: string | null };
	return {
		apps: listed.apps.map((row) => row.instance).sort(),
		active: listed.active,
		experiment: (experiments.data as { experiments: { fullId: string; on: boolean }[] }).experiments
			.filter((row) => row.fullId === EXPERIMENT)
			.map((row) => row.on),
		providers: (providers.data as { providers: { id: string }[] }).providers.map((row) => row.id),
	};
}

/** Starts the app on the same data, as the person does, and closes it after `act`. */
async function run<T>(act: (running: Desktop) => Promise<T>): Promise<T> {
	desktop = await openDesktop({ data });
	try {
		return await act(desktop);
	} finally {
		await desktop.close();
		desktop = undefined;
	}
}

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), 'loam-desktop-unreadable-'));
	data = await mkdtemp(join(scratch, 'data-'));
	await mkdir(join(data, 'webview'), { mode: 0o700 });
	await install('hello', await packApp(join(LOAM, 'apps/hello'), 'manifests/native.toml'));
	await install('notes', await packApp(join(LOAM, 'apps/notes')));
	const state = JSON.parse(await saved()) as Record<string, unknown>;
	// Nothing calls it: a provider that is listed is one the app started with.
	state.copilot = {
		default: PROVIDER.id,
		providers: [{ ...PROVIDER, endpoint: 'http://127.0.0.1:9/v1' }],
	};
	await writeFile(join(data, 'desktop-state.json'), JSON.stringify(state));
	const [bundle] = await readdir(join(data, 'plugins/hello'));
	manifestPath = join(data, 'plugins/hello', bundle as string, 'plugin-manifest.json');
	readable = await readFile(manifestPath, 'utf8');
});

afterAll(async () => {
	await desktop?.close();
	if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
});

it('#5670: starts without the one plugin it can not read, and has it back as it was once it can', async () => {
	const before = await run(async (running) => {
		for (const [name, input] of [
			['experiment-enable', { experiment: EXPERIMENT, audience: 'person' }],
			['app-open', { instance: 'hello' }],
		] as const) {
			const done = await running.call(name, input);
			expect(done.success, JSON.stringify(done.error)).toBe(true);
		}
		return shown(running);
	});
	expect(before).toEqual({
		apps: ['hello', 'notes'],
		active: 'hello',
		experiment: [true],
		providers: ['local'],
	});
	const record = await saved();

	const newer = { a_key_from_a_newer_loam: 1, ...JSON.parse(readable) };
	await writeFile(manifestPath, JSON.stringify(newer));
	const without = await run(async (running) => {
		const note = 'plugin hello is left out: its manifest has the key `a_key_from_a_newer_loam`';
		expect(running.stderr.lines.join('\n')).toContain(note);
		return shown(running);
	});
	expect(without).toEqual({
		apps: ['notes'],
		active: null,
		experiment: [],
		providers: ['local'],
	});
	expect(await saved()).toBe(record);
	const listed = plugin('list');
	expect(listed.stdout).toContain(
		'hello left out: its manifest has the key `a_key_from_a_newer_loam`, which this Loam does not know'
	);
	expect(listed.stdout).toContain('notes v0.1.0');

	await writeFile(manifestPath, readable);
	const after = await run(async (running) => {
		return shown(running);
	});
	expect(after).toEqual(before);
	expect(await saved()).toBe(record);
});

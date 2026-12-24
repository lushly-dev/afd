/**
 * The served site's `copilot` chunk, with its `createHostTransport` answered by a scripted model: the built chunk moves
 * beside it, and every other export is the built chunk's own.
 */
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelScriptV1 } from '@lushly-dev/loam-copilot/test-provider';
import type { DeploymentSite } from './harness';

/** Give `site`, before a page opens it, the scenarios' `model` (`bundlePage('scenario-model')`) and `extra` scripts. */
export async function scriptTheModel(
	site: DeploymentSite,
	model: string,
	extra?: Record<string, ModelScriptV1>
): Promise<void> {
	const assets = join(site.out, 'assets');
	const chunks: string[] = [];
	for (const name of await readdir(assets)) {
		if (!/^copilot-[\w-]+\.js$/.test(name)) continue;
		if (/\bcreateWebCopilot\b/.test(await readFile(join(assets, name), 'utf8'))) chunks.push(name);
	}
	if (chunks.length !== 1)
		throw new Error(`One copilot chunk expected, found ${chunks.join(', ')}`);
	const chunk = chunks[0] as string;
	const built = chunk.replace(/\.js$/, '.built.js');
	await rename(join(assets, chunk), join(assets, built));
	await writeFile(
		join(assets, chunk),
		[
			model,
			`export * from './${built}';`,
			`const model = loamTestPage.createScenarioProvider(${extra ? JSON.stringify({ extra }) : ''});`,
			'export function createHostTransport() {',
			'\treturn {',
			'\t\tasync send(provider, body, signal) {',
			"\t\t\tif (provider.kind !== 'test')",
			"\t\t\t\tthrow Object.assign(new Error('No model transport for this kind here'), { code: 'COPILOT_PROVIDER_UNKNOWN' });",
			'\t\t\treturn model.send(body, signal);',
			'\t\t},',
			'\t};',
			'}',
			'',
		].join('\n')
	);
}

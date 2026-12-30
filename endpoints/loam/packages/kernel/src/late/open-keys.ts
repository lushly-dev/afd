/**
 * @fileoverview A mounted app's page that asks for the Keys section of Settings (`dev.loam/open-keys`, app keys amendment, 9),
 * so that a person who needs a key can press a button where they need it. The page learns nothing about the keys.
 */

import type { PageSaveDeps, SavingPageV1 } from './page-save.js';

const refused = (message: string, suggestion: string) => ({
	code: 'VIEW_CALL_REFUSED',
	message,
	suggestion,
	details: { rpcCode: -32000 },
});

/**
 * Open the section, as the person's own call. `pressed` is as `savePage` has it: without it, a page could move the person away
 * from their work.
 *
 * @throws a refusal the page is told
 */
export async function openKeys(
	{ run }: Pick<PageSaveDeps, 'run'>,
	{ live, seen }: Pick<SavingPageV1, 'live' | 'seen'>,
	_params: unknown,
	pressed: boolean
): Promise<Record<string, never>> {
	if (!pressed || !live() || !seen())
		throw refused(
			'Loam opens Keys only when the person has just pressed something in this page',
			'Offer a button, and ask when they press it'
		);
	const opened = await run(
		'palette',
		'section-open',
		{ section: 'settings', target: 'loam.keys' },
		{},
		{}
	);
	if (!opened.success)
		throw refused('Loam could not open Keys', 'Tell the person to open Settings, then Keys');
	return {};
}

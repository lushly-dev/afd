/**
 * The replies that afd.dev's two home pages and the repository's README quote, kept in
 * `measure/replies.json`. If a command changes, run this package's tests with `-u`, then
 * `node scripts/build-site-agent-test.mjs`.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import { expect, it } from 'vitest';
import { createShop } from './shop.js';
import { ASSISTANT, playStory, requestLogLine } from './story.js';

/** A result as an agent reads it. */
const read = ({ metadata: _, ...result }: CommandResult<unknown>) => result;

async function call(command: string, input: Record<string, unknown>) {
	const { registry, clock } = createShop();
	return read(await registry.execute(command, input, { actor: ASSISTANT, clock }));
}

/** What an agent reads before it calls anything: a command's description, and one of its inputs. */
function described() {
	const { commands } = createShop();
	const command = (name: string) => commands.find((each) => each.name === name);
	return {
		command: command('refund-create')?.description,
		input: command('order-find')?.jsonSchema.properties?.item?.description,
	};
}

const refund = (orderId: string, reason: string) => call('refund-create', { orderId, reason });

it('returns the replies the home pages quote', async () => {
	const journal = await playStory();
	const replies = {
		described: described(),
		find: await call('order-find', { customer: 'Dana Reed', item: 'headphones' }),
		refunds: {
			'ord-1042': await refund('ord-1042', 'The headband arrived cracked'),
			'ord-1038': await refund('ord-1038', 'The headband arrived cracked'),
		},
		late: await refund('ord-0990', 'The case no longer closes'),
		large: await refund('ord-1051', 'The screen arrived cracked'),
		log: journal.map(requestLogLine),
		journal: journal.map(({ timestamp, actor, command, input, result }) => ({
			timestamp,
			actor,
			command,
			input,
			result: read(result),
		})),
	};
	await expect(`${JSON.stringify(replies, null, '\t')}\n`).toMatchFileSnapshot(
		'../measure/replies.json'
	);
});

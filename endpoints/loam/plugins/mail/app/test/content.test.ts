/**
 * A-T2, content as text (the app's amendment, section 6 and A2, A8): each view, fed results whose labelled parts hold
 * markup, script, an `href`, control characters, direction marks and default-ignorable characters, shows them as
 * text with the invisible ones escaped in one-line values, each sender's address beside its name, and each link's
 * target and host with a mark when `mismatched`. The views bind only text (checked on their source below), which FAST
 * sets as text nodes, so nothing from mail becomes an element or an attribute.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decidedLines, previewLine } from '../src/decisions.js';
import { Lists } from '../src/lists.js';
import { factsOf, Reading, recordOf } from '../src/reading.js';
import { blockedRowOf, ScreeningView, senderRowOf } from '../src/screening.js';
import { Search } from '../src/search.js';
import { aboutOf, StoriesView, storyRowOf, unsubscribeLinesOf } from '../src/stories.js';
import { bodyText, escapeOf, linkOf, oneLine, who, whoListed } from '../src/text.js';
import { proposalViewOf, storyViewOf, suggestionViewOf } from '../src/waiting.js';
import { listed, ok, scripted, statusOf } from './scripted.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

const RLO = '‮';
const ZWSP = '​';
const BEL = '\u0007';
const HOSTILE = `<img src=x onerror="alert(1)"><a href="https://evil.example">Ada</a>${RLO}gpj.exe${ZWSP}${BEL}`;
const SHOWN = `<img src=x onerror="alert(1)"><a href="https://evil.example">Ada</a>[U+202E]gpj.exe[U+200B][U+0007]`;

describe('A-T2: the shared text rules', () => {
	it('escapes controls, direction marks and default-ignorable characters in a one-line value, and keeps markup as text', () => {
		expect(oneLine(HOSTILE)).toBe(SHOWN);
		expect(oneLine('a\nb\tc')).toBe('a[U+000A]b[U+0009]c');
		for (const code of [
			0x061c, 0x200e, 0x200f, 0x202a, 0x2066, 0x2069, 0x2028, 0x00ad, 0xfeff, 0xe0041,
		])
			expect(oneLine(`x${String.fromCodePoint(code)}y`)).toBe(`x${escapeOf(code)}y`);
		// An emoji's joiner and presentation selector stay, as the engine's drafts allow them.
		expect(oneLine('👩‍💻️')).toBe('👩‍💻️');
		expect(oneLine(42)).toBe('');
	});

	it('keeps a body’s line breaks and runs of spaces, escaping the rest', () => {
		expect(bodyText(`Line one\r\n\r\n  indented\tcell${RLO}`)).toBe(
			'Line one\n\n  indented\tcell[U+202E]'
		);
	});

	it('shows a display name always with its address', () => {
		expect(who({ name: `Bank${RLO}`, address: 'desk@evil.example' })).toBe(
			'Bank[U+202E] <desk@evil.example>'
		);
		expect(who({ name: '', address: 'ada@example.com' })).toBe('ada@example.com');
		expect(who({ name: 'Ada', address: null })).toBe('Ada (no address)');
		expect(who(null)).toBe('Unknown sender');
	});

	it('shows a listed sender with its address, and an address that is the whole value once', () => {
		expect(whoListed(`Bank${RLO}`, 'desk@evil.example')).toBe('Bank[U+202E] <desk@evil.example>');
		// With no display name the engine gives the address as the name too.
		expect(whoListed('ada@example.com', 'ada@example.com')).toBe('ada@example.com');
		// A name that only looks like an address is still shown with the real one.
		expect(whoListed('ceo@bank.example', 'desk@evil.example')).toBe(
			'ceo@bank.example <desk@evil.example>'
		);
		expect(whoListed('', '')).toBe('Unknown sender');
	});

	it("shows a link's target as text, its host, and a mark when its text named another host", () => {
		expect(
			linkOf({
				target: `javascript:alert(1)${ZWSP}`,
				targetHost: '',
				textHost: 'bank.example',
				mismatched: true,
			})
		).toEqual({
			target: 'javascript:alert(1)[U+200B]',
			host: 'Goes to no host',
			mark: 'Its text names bank.example, not where it goes',
		});
		expect(
			linkOf({
				target: 'https://a.example/x',
				targetHost: 'a.example',
				textHost: '',
				mismatched: false,
			})
		).toEqual({ target: 'https://a.example/x', host: 'Goes to a.example', mark: '' });
	});
});

describe('A-T2: each view shows hostile content as text', () => {
	it('V1: a list row escapes the subject, sender and snippet, and shows the address beside the name', async () => {
		const { client } = scripted({
			'mail-status': [ok(statusOf([1, 1]))],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'me@example.com' }] })],
			'mail-policy-show': [ok({ policy: {} })],
			'mail-thread-list': [
				ok({
					mailbox: 1,
					threads: [
						listed(5, 10, {
							content: {
								trust: 'content',
								subject: HOSTILE,
								snippet: HOSTILE,
								lastSender: HOSTILE,
								lastSenderAddress: `desk${RLO}@evil.example`,
							},
						}),
						listed(6, 9, {
							content: {
								trust: 'content',
								subject: 'Plain',
								snippet: '',
								lastSender: 'bare@example.com',
								lastSenderAddress: 'bare@example.com',
							},
						}),
					],
					nextCursor: null,
				}),
			],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		expect(lists.rows[0]).toMatchObject({
			subject: SHOWN,
			snippet: SHOWN,
			lastSender: `${SHOWN} <desk[U+202E]@evil.example>`,
		});
		expect(lists.rows[1]?.lastSender).toBe('bare@example.com');
	});

	it('V1: a mailbox name from the provider is escaped', async () => {
		const status = statusOf([1, 1]);
		const inbox = status.accounts[0]?.mailboxes[0];
		if (inbox) inbox.name = { text: `In${RLO}box`, trust: 'content' };
		const { client } = scripted({
			'mail-status': [ok(status)],
			'mail-account-list': [ok({ accounts: [] })],
			'mail-policy-show': [ok({ policy: {} })],
			'mail-thread-list': [ok({ mailbox: 1, threads: [], nextCursor: null })],
		});
		const lists = new Lists(client);
		await lists.open({ view: 'inbox' });
		expect(lists.mailboxes[0]?.name).toBe('In[U+202E]box');
	});

	it('V3: a hit escapes its words and shows the address beside the name', async () => {
		const { client } = scripted({
			'mail-search': [
				ok({
					hits: [
						{
							message: 1,
							thread: 1,
							date: 1,
							content: {
								trust: 'content',
								sender: HOSTILE,
								senderAddress: `desk${RLO}@evil.example`,
								subject: HOSTILE,
								snippet: HOSTILE,
							},
						},
						{
							message: 2,
							thread: 2,
							date: 1,
							content: {
								trust: 'content',
								sender: 'bare@example.com',
								senderAddress: 'bare@example.com',
								subject: 'Plain',
								snippet: '',
							},
						},
					],
					nextCursor: null,
				}),
			],
		});
		const search = new Search(client);
		await search.run('ada');
		expect(search.hits[0]).toMatchObject({
			sender: `${SHOWN} <desk[U+202E]@evil.example>`,
			subject: SHOWN,
			snippet: SHOWN,
		});
		expect(search.hits[1]?.sender).toBe('bare@example.com');
	});

	it('V2: a message shows its sender with the address, recipients, text, links and files as text', async () => {
		const { client } = scripted({
			'mail-record-list': [ok({ records: [], nextCursor: null })],
			'mail-message-open': [
				ok({
					message: 9,
					thread: 9,
					remoteReferences: 2,
					evidence: { replyToDiffers: true, hiddenChars: 3, mismatchedLinks: 1, links: 2 },
					nextFrom: null,
					linksShown: 1,
					// As the engine's `Opened::result` gives them: inside the content part, never at the top.
					content: {
						trust: 'content',
						links: [
							{
								target: 'https://evil.example/login',
								targetHost: 'evil.example',
								textHost: 'bank.example',
								mismatched: true,
							},
						],
						sender: { name: `Bank${RLO}`, address: 'desk@evil.example' },
						to: [{ name: 'Me', address: 'me@example.com' }],
						cc: [],
						replyTo: [{ name: '', address: `other${ZWSP}@evil.example` }],
						subject: HOSTILE,
						text: `<script>alert(1)</script>\n  Pay${RLO} now`,
						files: [
							{
								place: '2',
								name: `invoice${RLO}fdp.exe`,
								type: 'application/pdf',
								size: 2048,
								typeDiffers: true,
							},
						],
					},
				}),
			],
		});
		const reading = new Reading(client);
		await reading.open(9, [
			{
				message: 9,
				date: 1,
				class: 'unknown',
				content: {
					trust: 'content',
					sender: { name: `Bank${RLO}`, address: 'desk@evil.example' },
					subject: HOSTILE,
					snippet: HOSTILE,
				},
			},
		]);
		const view = reading.messages[0];
		expect(view?.from).toBe('Bank[U+202E] <desk@evil.example>');
		expect(view?.subject).toBe(SHOWN);
		expect(view?.opened?.text).toBe('<script>alert(1)</script>\n  Pay[U+202E] now');
		expect(view?.opened?.to).toBe('Me <me@example.com>');
		expect(view?.opened?.replyTo).toBe('other[U+200B]@evil.example');
		expect(view?.opened?.links).toEqual([
			{
				target: 'https://evil.example/login',
				host: 'Goes to evil.example',
				mark: 'Its text names bank.example, not where it goes',
			},
		]);
		expect(view?.opened?.linksLeftOut).toBe(1);
		expect(view?.opened?.files.map((file) => [file.line, file.label])).toEqual([
			[
				'invoice[U+202E]fdp.exe, application/pdf, 2 KB: not the type it claims',
				'file 1 of message 9',
			],
		]);
		// The engine's facts, in the app's words and apart from content.
		expect(view?.facts).toEqual([
			'From someone new to you',
			"Replies go to an address other than the sender's",
			'3 hidden characters were left out',
			'1 link names another site than where it goes',
			'2 remote images or files were not loaded',
		]);
	});

	it("V2: a record beside a message is marked as an agent's, with its fields and passages as text", () => {
		expect(
			recordOf({
				record: 4,
				message: 8,
				type: 'request',
				proposer: { kind: 'agent', token: 'tok_1', name: `bot${RLO}` },
				content: {
					trust: 'content',
					fields: { summary: HOSTILE },
					passages: [`Can you${ZWSP} send it?`],
				},
			})
		).toEqual({
			record: 4,
			about: 'Recorded by an agent (bot[U+202E]): a request',
			fields: [`summary: ${SHOWN}`],
			passages: ['“Can you[U+200B] send it?”'],
			withdrawing: false,
			note: '',
		});
	});

	it('V6: proposals, sender suggestions and proposed stories escape hostile content and show sender addresses', () => {
		const proposal = proposalViewOf({
			operation: 7,
			command: 'mail-trash',
			state: 'proposed',
			messages: 120,
			query: { trust: 'content', written: { text: HOSTILE } },
			proposal: { proposer: { kind: 'agent', name: `bot${RLO}` } },
			preview: {
				approvable: true,
				digest: 'd'.repeat(43),
				byAccount: [{ account: 1, provider: 'icloud', places: 120 }],
				byMailbox: [{ mailbox: 9, name: { trust: 'content', text: `Notif${RLO}` }, places: 120 }],
				destinations: [
					{ mailbox: 3, name: { trust: 'content', text: `Trash${ZWSP}` }, places: 120 },
				],
				byClass: { bulk: 120 },
				knownSenders: { messages: 0, senders: 0 },
			},
		});
		expect(proposal.proposer).toBe('Proposed by an agent (bot[U+202E])');
		expect(proposal.query).toBe(`text: ${SHOWN}`);
		expect(proposal.mailboxes).toEqual(['Notif[U+202E]: 120 places']);
		expect(proposal.destinations).toEqual(['Into Trash[U+200B]: 120 places']);

		const suggestion = suggestionViewOf(
			{
				sender: 5,
				written: 0,
				content: { trust: 'content', name: HOSTILE, address: `desk${RLO}@evil.example` },
			},
			{
				suggestion: 11,
				sender: 5,
				decision: 'out',
				state: 'open',
				proposer: { kind: 'agent', name: `bot${ZWSP}` },
			}
		);
		expect(suggestion.senderLine).toBe(`${SHOWN} <desk[U+202E]@evil.example>`);
		expect(suggestion.proposer).toBe('Suggested by an agent (bot[U+200B])');

		const story = storyViewOf({
			story: 2,
			kind: 'situation',
			by: 'proposed',
			proposed: true,
			proposer: { kind: 'agent', name: `bot${BEL}` },
			messages: 1,
			content: { trust: 'content', title: HOSTILE },
		});
		expect(story.title).toBe(SHOWN);
		expect(story.about).toBe('Proposed situation story by an agent (bot[U+0007]) · 1 message');
	});

	it('V4 and V5: senders, previews, decisions, mail waiting, stories, members and unsubscribes escape hostile content and show sender addresses', async () => {
		const sender = { trust: 'content', name: HOSTILE, address: `desk${RLO}@evil.example` };
		const line = `${SHOWN} <desk[U+202E]@evil.example>`;
		expect(senderRowOf({ sender: 5, content: sender }).senderLine).toBe(line);
		expect(
			blockedRowOf({
				sender: 6,
				blockedAt: 1,
				by: { kind: 'person' },
				content: { address: HOSTILE },
			}).address
		).toBe(SHOWN);
		expect(
			previewLine({
				sender: 5,
				decision: 'in',
				current: `x${BEL}`,
				changes: 1,
				written: 0,
				content: sender,
			})
		).toBe(`${line} · Screen in (now x[U+0007]) · 1 held message changes class · never written to`);
		expect(
			decidedLines(
				{ decisions: [{ sender: 5, decision: 'out', previous: `y${ZWSP}` }] },
				new Map([[5, line]])
			)
		).toEqual([`${line}: was y[U+200B], now blocked`]);

		const { client } = scripted({
			'mail-sender-list': [ok({ senders: [], nextCursor: null })],
			'mail-status': [ok(statusOf([1, 1]))],
			'mail-message-list': [
				ok({
					messages: [
						{ message: 1, thread: 1, content: { sender, subject: HOSTILE, snippet: HOSTILE } },
					],
					nextCursor: null,
				}),
			],
			'mail-story-open': [
				ok({
					story: {
						story: 2,
						kind: 'stream',
						by: 'list',
						messages: 1,
						content: { trust: 'content', title: HOSTILE, listId: HOSTILE, senderAddress: HOSTILE },
					},
					kindsShown: [{ kind: 'k', messages: 1, content: { subject: HOSTILE } }],
					messages: [
						{
							message: 3,
							thread: 3,
							account: 1,
							class: 'bulk',
							content: { sender, subject: HOSTILE, snippet: HOSTILE, passage: HOSTILE },
						},
					],
					nextCursor: null,
				}),
			],
		});
		const screening = new ScreeningView(client);
		await screening.open();
		expect(screening.mail[0]).toMatchObject({ sender: line, subject: SHOWN, snippet: SHOWN });

		const stories = new StoriesView(client, { read: () => null, write: () => {} });
		await stories.openStory(2);
		expect(stories.card).toMatchObject({
			title: SHOWN,
			from: [`List: ${SHOWN}`, `Sender: ${SHOWN}`],
			kinds: [`1 message like “${SHOWN}”`],
		});
		expect(stories.members[0]).toMatchObject({
			sender: line,
			subject: SHOWN,
			snippet: SHOWN,
			passage: SHOWN,
		});
		expect(
			storyRowOf(
				{ story: 4, kind: 'stream', by: 'list', messages: 1, content: { title: HOSTILE } },
				false
			).title
		).toBe(SHOWN);
		expect(
			aboutOf({
				story: 4,
				kind: `situation${RLO}`,
				by: 'proposed',
				proposer: { kind: 'agent', name: `bot${BEL}` },
				messages: 1,
			})
		).toBe('Proposed situation[U+202E] by an agent (bot[U+0007]) · 1 message');
		expect(
			unsubscribeLinesOf({
				message: 3,
				method: 'one-click',
				digest: 'u'.repeat(43),
				account: { id: 1, address: `me${ZWSP}@example.com` },
				content: { target: HOSTILE, listId: HOSTILE, sender },
			})
		).toEqual([
			`By a one-click request to ${SHOWN}`,
			`List: ${SHOWN}`,
			`From: ${line}`,
			'Sent from your account me[U+200B]@example.com',
		]);
	});

	it('words only the facts the engine vouches for', () => {
		expect(factsOf({ authentication: null }, 'known')).toEqual([
			'From someone you have written to',
		]);
		expect(
			factsOf({ authentication: { spf: 'pass', dkim: 'fail', dmarc: 'none' } }, undefined)
		).toEqual(['Your provider checked the sender: SPF pass, DKIM fail, DMARC none']);
	});
});

describe('A-T2: the views bind only text', () => {
	const sources = readdirSync(SRC)
		.filter((name) => name.endsWith('.ts'))
		.map((name) => ({ name, text: readFileSync(`${SRC}${name}`, 'utf8') }));

	it('no source sets markup or builds it from a string', () => {
		for (const { name, text } of sources)
			expect(text, name).not.toMatch(
				/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|document\.write|unsafeHTML|createContextualFragment|srcdoc/
			);
	});

	it('no template binds a value to an href, src, style or event-handler attribute', () => {
		for (const { name, text } of sources)
			expect(text, name).not.toMatch(/\s(?:href|src|style|on[a-z]+)\s*=\s*["']?\$\{/);
	});

	it("A-T12: a message's HTML is bound to Loam's content frame and nowhere else", () => {
		const views = sources.map((source) => source.text).join('\n');
		// Each `<tag …>` whose text names the HTML, by its tag.
		const bound = [...views.matchAll(/<([a-z-]+)(?:"[^"]*"|[^>"])*:html="[^"]*"/g)].map(
			(found) => found[1]
		);
		expect(bound).toEqual(['loam-content-frame']);
		expect(views.match(/:html\s*=/g)).toHaveLength(1);
		// Every other binding that reads it asks only whether there is any.
		expect(views.match(/opened\?\.html \?\?/g)).toHaveLength(1);
	});

	it("every interpolation in the views' templates is a binding, a directive or a template, never a string", () => {
		// `views.ts` and the templates beside it (`views-parts.ts`, F7g's `views-screening.ts` and `views-stories.ts`,
		// F7i's `views-writing.ts`, F7k's `views-replysets.ts`).
		const templates = sources.filter((source) => /^views(?:-[a-z]+)?\.ts$/.test(source.name));
		expect(templates.map((source) => source.name).sort()).toEqual([
			'views-parts.ts',
			'views-replysets.ts',
			'views-screening.ts',
			'views-stories.ts',
			'views-writing.ts',
			'views.ts',
		]);
		const views = templates.map((source) => source.text).join('\n');
		const holes = [...views.matchAll(/\$\{\s*([^\s(}]*)/g)].map((found) => found[1] ?? '');
		expect(holes.length).toBeGreaterThan(20);
		// A hole inside a binding's own string (`thread/${r.thread}`) names the binding's parameter.
		for (const hole of holes)
			expect(
				hole === '' ||
					hole === 'when' ||
					hole === 'repeat' ||
					/^[a-z]+Template$/.test(hole) ||
					/^[a-z]\./.test(hole),
				hole
			).toBe(true);
	});
});

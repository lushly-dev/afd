/**
 * The `Found-by:` line a landing `fix` commit carries: how its bug was found and its class, so
 * that escapes and review findings can be grouped together (docs/features/active/
 * test-effectiveness, "Fix commits and escapes").
 *
 *   Found-by: <channel> <class> [#issue]
 *
 * One line per issue where a commit closes several. The line is read here exactly as Botcore's
 * fix-commit inventory reads it (`found_by` and `FIX` in
 * endpoints/botcore/src/botcore/commands/gate_outcome/main.py, the lists in its record.py): a
 * line whose key is `found-by:` in any case, anywhere in the message, and two or three words,
 * each in any case, split and ended as Python splits and ends them. A line the inventory could
 * not read is refused here, so a missing or mistyped line is never counted as `absent` or
 * `unknown` on main. One difference is left: `#issue` takes ASCII digits only, where Python's
 * `\d` takes any decimal digit, so a number in another script is refused here.
 *
 * Not checked yet: that a fix closing several issues has a line for each. A commit's message
 * rarely names what its pull request closes, so step two, which reads the pull request, asks it.
 *
 * The inventory tells a fix by git's subject (`%s`) and reads the lines from the whole message
 * (`%B`), so a caller passes both as git reads them from the commit that lands; `gitSubject` gives
 * git's subject of a message that is not a commit yet. Only the commit that lands is asked:
 * `pnpm branch:squash` checks the commit it would move the branch to, and the factory lane's fold
 * checks its own (botcore-factory's `squash.py`). A branch's own `fix` commits that answer its
 * review carry none. Step two of lushly-dev/afd#3185 runs this module
 * from the base in `ci-ok`, so it imports only scripts/findings-lists.mjs, which imports nothing.
 */

import { CHANNELS, CLASSES } from './findings-lists.mjs';

// The channel and class lists live in findings-lists.mjs, which findings-lists.test.mjs holds to
// Botcore's record.py. ci-ok's step two fetches it with this module from the base.
export { CHANNELS, CLASSES };

const FIX = /^fix(?:\([^)\n]*\))?!?:/;
// One line of a message as Python's `re.MULTILINE` sees it: lines end at `\n` alone, so `.`
// takes a `\r`, a U+2028 or a U+2029 as it does, which JavaScript's `m` flag would end a line at.
const FOUND_BY = /^found-by:[ \t]*(.*?)[ \t]*$/is;
// The characters Python's `str.split()` breaks words at, where `\s` differs (U+FEFF is not one;
// U+001C to U+001F and U+0085 are).
// biome-ignore lint/suspicious/noControlCharactersInRegex: Python's str.split() breaks at U+001C to U+001F
const SPACE = /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
const ISSUE = /^#(\d+)$/;

/** Whether a subject is of type `fix` (`fix:`, `fix(scope):`, either with `!`). */
export function isFix(subject) {
	return FIX.test(subject);
}

/** git's own `isspace`, which git trims and skips lines by: no vertical tab or form feed. */
const GIT_SPACE = /^[\t\n\r ]*$/;

/**
 * A message's subject as git's `%s` gives it: blank lines at the start skipped, then the first
 * paragraph's lines, each without its trailing white space, joined by single spaces.
 */
export function gitSubject(message) {
	const lines = message.split('\n');
	let at = 0;
	while (at < lines.length && GIT_SPACE.test(lines[at])) at += 1;
	const subject = [];
	for (; at < lines.length && !GIT_SPACE.test(lines[at]); at += 1)
		subject.push(lines[at].replace(/[\t\n\r ]+$/, ''));
	return subject.join(' ');
}

/**
 * A message's `Found-by:` lines: `lines` as `[channel, class, issue or null]`, each once, and
 * `unread`, the text of each line not on the lists.
 */
export function foundBy(message) {
	const lines = [];
	const unread = [];
	for (const text of message.split('\n')) {
		const match = FOUND_BY.exec(text);
		if (match === null) continue;
		const words = match[1].split(SPACE).filter(Boolean);
		const issue = words.length === 3 ? ISSUE.exec(words[2]) : null;
		if (
			(words.length !== 2 && words.length !== 3) ||
			!CHANNELS.includes(words[0].toLowerCase()) ||
			!CLASSES.includes(words[1].toLowerCase()) ||
			(words.length === 3 && issue === null)
		) {
			unread.push(match[0]);
			continue;
		}
		// Python's int has no limit: a number past 2^53 stays exact, and two such lines stay two.
		const number = issue ? BigInt(issue[1]) : null;
		const line = [
			words[0].toLowerCase(),
			words[1].toLowerCase(),
			number === null || number > BigInt(Number.MAX_SAFE_INTEGER) ? number : Number(number),
		];
		if (!lines.some((seen) => seen.every((part, at) => part === line[at]))) lines.push(line);
	}
	return { lines, unread };
}

/** What to write, with both lists, for a refusal's last lines. */
export const FOUND_BY_HELP = [
	'Write one line for each issue it closes: Found-by: <channel> <class> [#issue],',
	`  channel: ${CHANNELS.join(', ')}`,
	`  class: ${CLASSES.join(', ')}`,
	'as in "Found-by: use contract #123". A fix that no issue tracks leaves the number out.',
];

/**
 * Why a commit whose whole message is `message` cannot land: empty for one whose subject is not a
 * `fix`, or a `fix` whose every `Found-by:` line reads and that has at least one. `subject` is
 * git's `%s` of that commit; without it, `gitSubject(message)`.
 */
export function foundByProblems(message, subject = gitSubject(message)) {
	if (!isFix(subject)) return [];
	const { lines, unread } = foundBy(message);
	const problems = unread.map(
		(line) => `"${line}" is not a line the inventory can read: replace or remove it.`
	);
	if (lines.length === 0 && unread.length === 0)
		problems.push('It is a fix and has no Found-by line, which says how the bug was found.');
	return problems;
}

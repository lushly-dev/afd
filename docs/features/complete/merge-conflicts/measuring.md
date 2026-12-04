# Measuring merge conflicts again

The [plan](merge-conflicts.plan.md#baseline) counted merges of `main` by commit headline. That count reads 0 for any window after 2026-11-21: since [#1901](https://github.com/lushly-dev/afd/pull/1901), `pnpm branch:squash` folds a branch into one commit before every push, so no pull request holds a merge of `main` any more. A later measurement uses the method below, which the [one-week measurement](STATUS.md#measure) used ([#2662](https://github.com/lushly-dev/afd/pull/2662)). How often a file is edited is still counted with the plan's `git log` command.

## What is counted

- **A base-sync:** a commit of `main` that a pushed head newly sat on, or that a pushed head had merged before its fold. The heads are every one the pull request was force-pushed from or to, and its last.
- **A base-sync that conflicted:** one that `git merge-tree` cannot merge by itself. A merge is replayed from its two parents, and a moved head from the head pushed before it and the `main` it moved onto.
- **The queue's removals:** each time the merge queue took a pull request out, by its reason. `merge_conflict` is a conflict with `main` or a pull request ahead of it, `failed_checks` and `checks_timed_out` are its checks, and `merged` is a landing, not a removal.

## What is a floor

- **Base-syncs**, for two reasons. A base moved before the pull request opened is not seen, because GitHub records pushes only from then on (a merge that the first pushed head still held is seen). And several syncs between two pushes count once, because only a pushed head is known.
- **Base-syncs that conflicted**, for the same reasons.

The queue's removals are not a floor: GitHub records each one.

The plan's baseline of 64 is a floor too, of another kind: it counted the merges left on each branch's final head, so it missed a rebase, and a merge that a later force-push dropped. A count from this method is therefore neither more nor fewer than the baseline's by itself. Compare only figures that this script gave for both windows.

## The reads

Run these in an empty folder outside the repository, with `gh` signed in. First the sample. Give the search times, such as `2026-11-25T03:04:00Z`, not dates: it returns at most `--limit` pull requests, newest first, so a window that has not ended, or that holds more than the limit, gives another sample the next day. Leave out the npm version pull requests, as `-head:changeset-release` does: `release.yml` force-pushes those onto each new `main`, and every refresh would count as a base-sync (#2467 and #2468 alone give 438).

```bash
gh pr list -R lushly-dev/afd --state merged --limit 500 --json number --jq '.[].number' \
  --search 'is:pr is:merged merged:<from>..<to> -author:app/dependabot -head:changeset-release' > prs.txt

cat > heads.graphql <<'QUERY'
query($n: Int!) { repository(owner: "lushly-dev", name: "afd") { pullRequest(number: $n) {
  number headRefOid mergeCommit { oid }
  timelineItems(first: 250, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) { pageInfo { hasNextPage } nodes {
    ... on HeadRefForcePushedEvent { beforeCommit { oid } afterCommit { oid } }
    ... on RemovedFromMergeQueueEvent { reason } } } } } }
QUERY
for n in $(cat prs.txt); do
  gh api graphql -F n="$n" -F query=@heads.graphql --jq '.data.repository.pullRequest'
done > prs.jsonl
```

Then save this as `syncs.mjs` beside them and run `node syncs.mjs <path of an AFD checkout>`, after a `git fetch origin main` there. It fetches the pushed heads, which no branch holds any more, and writes nothing else.

```js
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const git = (...args) =>
	execFileSync('git', ['-C', process.argv[2], ...args], { encoding: 'utf8', maxBuffer: 1e9 }).trim();
const status = (...args) => spawnSync('git', ['-C', process.argv[2], ...args]).status;
const prs = readFileSync('prs.jsonl', 'utf8').trim().split('\n').map((line) => JSON.parse(line));

for (const pr of prs)
	if (pr.timelineItems.pageInfo.hasNextPage) throw new Error(`#${pr.number} has more events than one page`);

/** Every head the pull request was force-pushed from or to, in order, and its last. */
const headsOf = (pr) => {
	const pushes = pr.timelineItems.nodes.filter((event) => event.afterCommit || event.beforeCommit);
	const oids = pushes.flatMap((event) => [event.beforeCommit?.oid, event.afterCommit?.oid]);
	return [...new Set([...oids, pr.headRefOid])].filter(Boolean);
};
const missing = [...new Set(prs.flatMap(headsOf))].filter((oid) => status('cat-file', '-e', `${oid}^{commit}`));
for (let i = 0; i < missing.length; i += 50)
	git('fetch', '-q', '--no-tags', 'origin', ...missing.slice(i, i + 50));

const syncs = []; // { number, how, conflicted }
for (const pr of prs) {
	const main = `${pr.mergeCommit.oid}^`; // main as the pull request landed on it
	const seen = new Set();
	const replay = (how, ours, theirs) => {
		const code = status('merge-tree', '--write-tree', ours, theirs);
		if (code !== 0 && code !== 1) throw new Error(`merge-tree ${ours} ${theirs}: ${code}`);
		syncs.push({ number: pr.number, how, conflicted: code === 1 });
	};
	let previous = null;
	for (const head of headsOf(pr)) {
		const base = git('merge-base', head, main);
		const merges = git('rev-list', '--merges', '--reverse', '--parents', `${base}..${head}`);
		for (const [, ours, theirs] of merges.split('\n').filter(Boolean).map((line) => line.split(' '))) {
			if (seen.has(theirs) || status('merge-base', '--is-ancestor', theirs, main)) continue;
			seen.add(theirs);
			replay('merged', ours, theirs);
		}
		// The first head's base is where the branch started, not a sync.
		if (previous && !seen.has(base)) replay('moved', previous, base);
		seen.add(base);
		previous = head;
	}
}
const report = (name, rows) =>
	console.log(`${name}: ${rows.length} in ${new Set(rows.map((row) => row.number)).size} pull requests`);
console.log(`${prs.length} pull requests`);
report('base-syncs', syncs);
for (const how of ['moved', 'merged']) report(`  ${how}`, syncs.filter((sync) => sync.how === how));
report('base-syncs that conflicted', syncs.filter((sync) => sync.conflicted));
const removals = prs.flatMap(({ number, timelineItems }) =>
	timelineItems.nodes.filter((event) => event.reason).map(({ reason }) => ({ number, reason }))
);
for (const reason of new Set(removals.map((row) => row.reason)))
	report(`queue: ${reason}`, removals.filter((row) => row.reason === reason));
```

For the paths that conflicted, add `--name-only --no-messages` to `merge-tree` and read its output.

## Checking the method

Run on 2026-12-04 over the one-week measurement's own 100 pull requests, this gives its figures: 89 base-syncs in 55 pull requests (83 moved, 6 merged), 48 of them conflicting in 31, and from the queue 24 removals for `merge_conflict` in 16 and 12 for checks (10 failed, 2 timed out). Their search is `merged:2026-11-25T03:04:00Z..2026-11-26T15:41:59Z`, which returns 102 pull requests today; leave out #2492 and #2494, which that sample did not hold.

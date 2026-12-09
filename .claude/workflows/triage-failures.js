export const meta = {
	name: "triage-failures",
	description:
		"Classify failed CI runs against known flake issues and draft the comment each needs, without changing anything",
	whenToUse:
		"When a queue watch or a PR shows failed runs to explain. Pass args.failures as [{repo: 'owner/name', run, job?, pr?, note?}], with run, job and pr as numeric ids.",
	phases: [
		{ title: "Classify", detail: "read each failed log and match it to an issue or a culprit" },
		{ title: "Verify", detail: "an independent agent tries to refute each classification" },
		{ title: "Draft", detail: "the comment or issue each failure needs" },
	],
};

// Read-only by contract: agents read logs, runs, PRs and issues, and return drafts.
// The calling session posts what it accepts. Nothing here reruns, labels, comments,
// pushes or enqueues.

const READ_ONLY =
	"Read only: do not rerun, cancel, comment, label, close, push or enqueue anything. " +
	"Use `gh` for GitHub reads; on Windows run it from the Bash tool, not PowerShell.";

const CLASSES = ["known-flake", "recurring-flake", "new-flake", "regression", "infra", "unknown"];

const CLASSIFY = {
	type: "object",
	properties: {
		runUrl: { type: "string" },
		failingJob: { type: "string" },
		failingTest: { type: "string", description: "test, check or step name; empty if none" },
		signature: {
			type: "string",
			description: "one line naming the failure, with run ids, times, paths and hashes removed",
		},
		excerpt: { type: "string", description: "at most 30 log lines that show the failure" },
		classification: { type: "string", enum: CLASSES },
		issueUrl: { type: "string", description: "matching issue URL, or empty" },
		culprit: { type: "string", description: "PR or commit URL that caused it, or empty" },
		seenElsewhere: { type: "array", items: { type: "string" }, description: "other run URLs" },
		reasoning: { type: "string" },
		confidence: { type: "string", enum: ["high", "medium", "low"] },
	},
	required: ["runUrl", "signature", "excerpt", "classification", "reasoning", "confidence"],
};

const VERDICT = {
	type: "object",
	properties: {
		refuted: { type: "boolean" },
		classification: { type: "string", enum: CLASSES },
		issueUrl: {
			type: "string",
			description: "the issue matching your class, even when it is theirs; empty if none",
		},
		culprit: { type: "string", description: "the culprit for your class, or empty" },
		reason: { type: "string" },
	},
	required: ["refuted", "classification", "issueUrl", "culprit", "reason"],
};

const DRAFT = {
	type: "object",
	properties: {
		action: {
			type: "string",
			enum: ["comment-issue", "file-issue", "comment-pr", "rerun", "none"],
		},
		target: { type: "string", description: "issue or PR URL; the repository for file-issue" },
		title: { type: "string", description: "the new issue's title for file-issue, else empty" },
		body: { type: "string" },
	},
	required: ["action", "target", "title", "body"],
};

// GitHub's closing keywords before an issue reference: a draft reused in a PR body or
// commit with one of these would close the issue.
const CLOSING =
	/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b[\s:]*(([\w.-]+\/[\w.-]+)?#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)/i;

const given = Array.isArray(args?.failures) ? args.failures : [];
const isId = (v) => /^\d+$/.test(String(v ?? ""));
const valid = (f) =>
	typeof f?.repo === "string" &&
	f.repo.includes("/") &&
	isId(f.run) &&
	(f.job == null || isId(f.job)) &&
	(f.pr == null || isId(f.pr));
const failures = given.filter(valid);
const skippedAt = given.flatMap((f, i) => (valid(f) ? [] : [i]));
if (skippedAt.length)
	log(
		`Skipped entries at index ${skippedAt.join(", ")}: each needs repo as owner/name and ` +
			"run (and job and pr, when given) as numeric ids.",
	);
if (!failures.length) {
	log("No valid failures in args.failures; nothing to triage.");
	return { results: [], groups: {}, dropped: [], skipped: given.length };
}

const describe = (f) =>
	[
		`Repository: ${f.repo}`,
		`Run: ${f.run}`,
		f.job ? `Job: ${f.job}` : "",
		f.pr ? `Pull request under test: #${f.pr}` : "",
		f.note ? `Context from the caller: ${f.note}` : "",
	]
		.filter(Boolean)
		.join("\n");

const classify = (f) =>
	agent(
		`Explain one failed CI run.\n\n${describe(f)}\n\n` +
			"1. Read the failed log: `gh run view <run> --repo <repo> --log-failed` (add `--job <id>` " +
			"when given). If that is empty, use `gh api repos/<repo>/actions/jobs/<job>/logs`. " +
			"Find the first real failure, not the cascade after it.\n" +
			"2. Search the repository's issues, open and closed, for the failing test or error: " +
			'`gh issue list --repo <repo> --state all --search "<words> in:title,body,comments"`. ' +
			"Read the best matches' latest comments.\n" +
			"3. Decide whether the change under test caused it: compare the failing files with " +
			"`gh pr diff <pr> --repo <repo> --name-only`, and look for the same failure on other " +
			"recent runs of that workflow (`gh run list --repo <repo> --workflow <name> --status failure`).\n\n" +
			"Classes: known-flake (an open issue covers it), recurring-flake (a closed issue " +
			"claimed a fix but it is back), new-flake (no issue; unrelated to the change, or seen " +
			"on unrelated runs), regression (the change under test, or main, broke it), infra " +
			"(runner, network, disk, auth or cancellation outside the test), unknown.\n" +
			`${READ_ONLY} Give full URLs.`,
		{ label: `classify:${f.repo.split("/").pop()}#${f.run}`, phase: "Classify", schema: CLASSIFY },
	);

const verify = (c, f) =>
	agent(
		`Another agent classified a failed CI run. Try to refute it.\n\n${describe(f)}\n\n` +
			`Their result:\n${JSON.stringify(c, null, 2)}\n\n` +
			"Check it yourself from the log, the issue and the PR diff: is the excerpt the first " +
			"real failure, does the issue really describe this failure (same test and same error, " +
			"not just the same file), and could the change under test have caused it? Set " +
			"refuted=true only with evidence, and give the class you would pick. When refuted, also " +
			"give the issue and culprit that fit your class, repeating theirs where they still fit. " +
			READ_ONLY,
		{ label: `verify:${f.repo.split("/").pop()}#${f.run}`, phase: "Verify", schema: VERDICT },
	);

const draft = (r, f) =>
	agent(
		`Draft the GitHub text for this triaged CI failure.\n\n${describe(f)}\n\n` +
			`Result:\n${JSON.stringify(r, null, 2)}\n\n` +
			"Pick one action: comment-issue (add this occurrence to issueUrl), file-issue (new " +
			"flake or regression with no issue; title in the repository's conventional-commit " +
			"style, such as `test: ...`; empty for other actions), comment-pr (the change under test broke it), rerun (infra " +
			"only, nothing worth recording) or none.\n" +
			"Body: plain short prose; the run URL in full; the failing test and the key log lines " +
			"in a code block; what differs from earlier occurrences. Never put a closing keyword " +
			"(close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved) before an issue " +
			"number; write 'tracked in #n' or 'see #n'. Never include session, thread " +
			"or environment ids, tokens or secrets. Return the draft; post nothing. " +
			READ_ONLY,
		{ label: `draft:${f.repo.split("/").pop()}#${f.run}`, phase: "Draft", schema: DRAFT, effort: "low" },
	);

// A later stage that fails keeps what the earlier stages found, whether agent() throws or rejects.
const settle = async (run, what) => {
	try {
		return await run();
	} catch (e) {
		log(`${what} failed: ${e}`);
		return null;
	}
};

const results = await pipeline(
	failures,
	(_, f) => classify(f),
	async (c, f) => {
		if (!c) return null;
		const v = await settle(() => verify(c, f), `verify for run ${f.run}`);
		if (!v || !v.refuted) return { ...c, verified: Boolean(v), verdict: v };
		return {
			...c,
			classification: v.classification,
			// The classifier's links and reasoning argued for the refuted class; keep only the verifier's.
			issueUrl: v.issueUrl ?? "",
			culprit: v.culprit ?? "",
			reasoning: v.reason,
			confidence: "low",
			verified: true,
			verdict: v,
		};
	},
	async (r, f) => {
		if (!r) return null;
		const d = await settle(() => draft(r, f), `draft for run ${f.run}`);
		if (!d) return { ...r, draft: null };
		// Plain-code checks on what the prompt asked for, so the caller sees a breach instead of posting it.
		const warnings = [];
		if (CLOSING.test(`${d.title} ${d.body}`)) warnings.push("closing keyword before an issue number");
		if (d.action === "file-issue" && !d.title.trim()) warnings.push("file-issue draft without a title");
		return { ...r, draft: warnings.length ? { ...d, warnings } : d };
	},
);

const dropped = failures.filter((_, i) => !results[i]);
if (dropped.length) log(`No result for ${dropped.length} run(s): ${dropped.map((f) => f.run).join(", ")}`);

// Several runs often fail the same way; group them so the caller posts once.
const groups = Object.create(null);
for (const r of results.filter(Boolean)) (groups[r.signature] ??= []).push(r.runUrl);

return {
	results: results.filter(Boolean),
	groups,
	dropped: dropped.map((f) => f.run),
	skipped: given.length - failures.length,
};

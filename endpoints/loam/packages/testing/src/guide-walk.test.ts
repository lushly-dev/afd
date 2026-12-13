/**
 * P8-G3 (phase 8 specification, §3.1, §3.3, §6.1): guide-walk test for every Markdown page in
 * `endpoints/loam/docs/guides/` (excluding `reference/`).
 *
 * Verifies:
 * 1. Every guide page names its reader (`Author`, `Deployer`, `Operator`, or `Both`) in its first paragraph.
 * 2. Every fenced shell block (`sh`, `bash`, `shell` — including indented, blockquoted, leading-space,
 *    and info-string-attributed fences) is explicitly annotated with either `<!-- guide-run -->`
 *    (plus optional `<!-- guide-expect: <substring> -->`) or `<!-- not-run: <reason> -->`.
 * 3. Every page stays within its committed `NOT_RUN_ALLOWANCE` (`quickstart-app.md` is strictly `0`).
 * 4. Every `<!-- guide-run -->` block executes sequentially per page in a fresh temp directory
 *    against the workspace-built `@lushly-dev/loam-*` packages and local `node_modules/.bin`
 *    toolchain with external network egress blocked (loopback preserved).
 */

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	GUIDES_DIR,
	type GuideBlock,
	listGuideFiles,
	parseGuidePage,
	prepareGuideEnvironment,
	runGuideShellBlock,
} from '../../cli/scripts/guide-walk-lib.mjs';

/** Committed per-page `not-run` fence allowances (phase 8 specification, §3.3). */
const NOT_RUN_ALLOWANCE: Readonly<Record<string, number>> = {
	'README.md': 0,
	'quickstart-app.md': 0,
	'quickstart-builder.md': 1,
	'app-kinds.md': 0,
	'surfaces-and-compositions.md': 0,
	'documents-and-automations.md': 0,
	'testing-and-affordance.md': 0,
	'plugins-and-desktop.md': 1,
	'deploy.md': 5,
	'desktop-store.md': 3,
};

describe('P8-G3: guide-walk verification', () => {
	it('P8-G3: every guide page names its reader, annotates every shell fence, and stays within its committed not-run allowance', async () => {
		const entries = await listGuideFiles(GUIDES_DIR);
		const expectedPages = Object.keys(NOT_RUN_ALLOWANCE).sort();
		expect(entries).toEqual(expectedPages);
		expect(NOT_RUN_ALLOWANCE['quickstart-app.md']).toBe(0);

		for (const file of entries) {
			const markdown = await readFile(join(GUIDES_DIR, file), 'utf8');
			const parsed = parseGuidePage(markdown);
			expect(
				parsed.hasReaderInFirstParagraph,
				`${file}: first paragraph must name its reader (Author, Deployer, Operator, or Both)`
			).toBe(true);
			expect(parsed.errors, `${file}: shell fence annotation errors`).toEqual([]);

			const notRunCount = parsed.blocks.filter((b) => b.kind === 'not-run').length;
			const allowance = NOT_RUN_ALLOWANCE[file] ?? 0;
			expect(
				notRunCount,
				`${file}: found ${notRunCount} not-run block(s), allowance is ${allowance}`
			).toBeLessThanOrEqual(allowance);
		}
	});

	it('P8-G3: executes every <!-- guide-run --> block sequentially per guide page offline', async () => {
		const envRoot = await mkdtemp(join(tmpdir(), 'loam-guide-env-'));
		try {
			const { env, bash } = await prepareGuideEnvironment(envRoot);
			const files = Object.keys(NOT_RUN_ALLOWANCE).sort();
			let totalRunBlocks = 0;

			for (const file of files) {
				const markdown = await readFile(join(GUIDES_DIR, file), 'utf8');
				const parsed = parseGuidePage(markdown);
				const runBlocks = parsed.blocks.filter(
					(block): block is Extract<GuideBlock, { kind: 'run' }> => block.kind === 'run'
				);
				if (runBlocks.length === 0) continue;

				const workDir = join(envRoot, `work-${file.replace(/[^a-z0-9]/gi, '-')}`);
				await mkdir(workDir, { recursive: true });

				for (const block of runBlocks) {
					totalRunBlocks += 1;
					const result = runGuideShellBlock(block.code, { cwd: workDir, env, bash });
					const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
					expect(
						result.status,
						`${file}:${block.line} failed:\n${block.code}\n---\n${output}`
					).toBe(0);
					for (const expected of block.expects) {
						expect(
							output,
							`${file}:${block.line} output missing expected substring ${JSON.stringify(expected)}`
						).toContain(expected);
					}
				}
			}

			expect(totalRunBlocks).toBeGreaterThanOrEqual(6);
		} finally {
			await rm(envRoot, { recursive: true, force: true });
		}
	}, 180_000);

	it('P8-G3: offline guard denies external egress (including 127.example.com) while preserving loopback', async () => {
		const envRoot = await mkdtemp(join(tmpdir(), 'loam-guide-offline-'));
		try {
			const { env, bash } = await prepareGuideEnvironment(envRoot);
			const probe = `
node --input-type=module -e '
import { createServer } from "node:http";
import net from "node:net";

// 1. External fetch and deceptive 127.* DNS hostnames must fail closed.
for (const url of ["https://example.com/", "https://127.example.com/"]) {
  let errCode = null;
  try {
    await fetch(url);
  } catch (err) {
    errCode = err?.code ?? String(err);
  }
  if (errCode !== "ERR_OFFLINE_EGRESS_DENIED") {
    throw new Error(\`Expected external fetch denial for \${url}, got \${errCode}\`);
  }
}

// 2. External raw TCP socket must fail closed.
let netErr = null;
try {
  net.connect({ host: "1.1.1.1", port: 80 });
} catch (err) {
  netErr = err?.code ?? String(err);
}
if (netErr !== "ERR_OFFLINE_EGRESS_DENIED") {
  throw new Error(\`Expected external TCP denial, got \${netErr}\`);
}

// 3. Loopback HTTP must still work.
const server = createServer((_req, res) => res.writeHead(200).end("ok"));
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const { port } = server.address();
const text = await (await fetch(\`http://127.0.0.1:\${port}/\`)).text();
server.close();
server.closeAllConnections();
if (text !== "ok") throw new Error(\`Unexpected loopback body: \${text}\`);
console.log("OFFLINE_GUARD_OK");
'
`;
			const result = runGuideShellBlock(probe, { cwd: envRoot, env, bash, timeout: 30_000 });
			const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
			expect(result.status, output).toBe(0);
			expect(output).toContain('OFFLINE_GUARD_OK');
		} finally {
			await rm(envRoot, { recursive: true, force: true });
		}
	});

	it('P8-G3: parser rejects missing reader, unmarked/indented/blockquoted/info-string/unclosed fences, and strips list-nested heredoc indent', () => {
		const bad = [
			'# Broken guide',
			'',
			'No reader metadata in this paragraph.',
			'',
			'```sh',
			'echo unmarked',
			'```',
			'',
			'``` sh',
			'false',
			'```',
			'',
			'```bash title="setup"',
			'false',
			'```',
			'',
			'> ```sh',
			'> false',
			'> ```',
			'',
			'<!-- not-run:   -->',
			'```bash',
			'echo empty-reason',
			'```',
			'',
			'<!-- guide-run -->',
			'<!-- not-run: conflict -->',
			'```sh',
			'echo conflict',
			'```',
			'',
			'1. Indented unmarked shell block:',
			'',
			'   ```sh',
			'   echo indented',
			'   ```',
			'',
			'<!-- guide-run -->',
			'```sh',
			'echo unclosed',
		].join('\n');

		const parsedBad = parseGuidePage(bad);
		expect(parsedBad.hasReaderInFirstParagraph).toBe(false);
		expect(parsedBad.errors).toHaveLength(8);
		expect(parsedBad.blocks).toHaveLength(0);

		const nestedHeredoc = [
			'# Nested heredoc',
			'',
			'Reader: **Author**.',
			'',
			'1. Write a file inside a list item:',
			'',
			'   <!-- guide-run -->',
			'   ```sh',
			"   cat <<'EOF'",
			'   hello',
			'   EOF',
			'   ```',
		].join('\n');

		const parsedNested = parseGuidePage(nestedHeredoc);
		expect(parsedNested.hasReaderInFirstParagraph).toBe(true);
		expect(parsedNested.errors).toEqual([]);
		expect(parsedNested.blocks).toHaveLength(1);
		expect(parsedNested.blocks[0]).toMatchObject({
			kind: 'run',
			code: "cat <<'EOF'\nhello\nEOF",
		});

		// Top-level fence must preserve literal leading spaces and leading `>` characters verbatim.
		const verbatimTop = [
			'# Verbatim body',
			'',
			'Reader: **Author**.',
			'',
			'<!-- guide-run -->',
			'```sh',
			"cat <<'EOF'",
			'    "indented": true',
			'> literal-gt',
			'EOF',
			'```',
		].join('\n');
		const parsedVerbatim = parseGuidePage(verbatimTop);
		expect(parsedVerbatim.errors).toEqual([]);
		expect(parsedVerbatim.blocks[0]).toMatchObject({
			kind: 'run',
			code: 'cat <<\'EOF\'\n    "indented": true\n> literal-gt\nEOF',
		});

		// An unclosed blockquoted fence must report an error and not swallow a later unmarked fence.
		const unclosedQuote = [
			'# Unclosed blockquote fence',
			'',
			'Reader: **Author**.',
			'',
			'> <!-- guide-run -->',
			'> ```sh',
			'> echo inside',
			'',
			'Paragraph outside the blockquote.',
			'',
			'```sh',
			'echo unmarked-after',
			'```',
		].join('\n');
		const parsedUnclosedQuote = parseGuidePage(unclosedQuote);
		expect(parsedUnclosedQuote.errors).toHaveLength(2);
		expect(parsedUnclosedQuote.errors[0]).toContain('unclosed fenced code block');
		expect(parsedUnclosedQuote.errors[1]).toContain('unmarked shell fence');
	});
});

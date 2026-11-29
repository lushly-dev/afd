/** scripts/check-tailnet-literals.mjs: tailnet addresses stay out of tracked files (#2472). */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ALLOWED_IPV4, findLiterals, run } from './check-tailnet-literals.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'check-tailnet-literals.mjs');
// Built at run time, so this file holds no literal the check would refuse.
const ip = (...octets) => octets.join('.');
const v6 = (...groups) => groups.join(':');
const PLANTED = ip(100, 82, 142, 64);

const roots = [];
after(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A git repository with `files` added to the index. */
function repo(files) {
	const root = mkdtempSync(join(tmpdir(), 'tailnet-literals-'));
	roots.push(root);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
	);
	execFileSync('git', ['init', '-q'], { cwd: root, env });
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	execFileSync('git', ['add', '-A'], { cwd: root, env });
	return root;
}

const quiet = () => {
	const lines = [];
	return { lines, error: (line) => lines.push(line) };
};

test('a tailnet address anywhere in the range is found, with its line and column', () => {
	const text = `one\nexport URL=http://${PLANTED}:8787\n`;
	assert.deepEqual(findLiterals(text), [{ line: 2, column: 19, literal: PLANTED }]);
	for (const literal of [ip(100, 64, 0, 2), ip(100, 127, 255, 255), ip(100, 101, 102, 103)]) {
		assert.equal(findLiterals(`"${literal}"`).length, 1, literal);
	}
});

test('a CIDR block inside the range is refused, but not the range itself', () => {
	assert.equal(findLiterals(`${PLANTED}/32`).length, 1);
	assert.equal(findLiterals(`${ip(100, 100, 0, 0)}/16`).length, 1);
	assert.deepEqual(findLiterals(`allowed: ${ip(100, 64, 0, 0)}/10`), []);
});

test('the edge addresses the range checks test with are allowed', () => {
	for (const literal of ALLOWED_IPV4) assert.deepEqual(findLiterals(`'${literal}'`), [], literal);
});

test('addresses outside the range, and dotted runs that are not addresses, pass', () => {
	const fine = [
		ip(100, 63, 255, 255),
		ip(100, 128, 0, 1),
		ip(10, 100, 64, 1),
		ip(192, 168, 1, 20),
		`v${ip(1, 100, 82, 142, 64)}`, // five numbers: a version, not an address
		ip(100, 300, 1, 1),
		`gateway.example:8787`,
	];
	for (const text of fine) assert.deepEqual(findLiterals(text), [], text);
});

test('a Tailscale IPv6 address is refused, written out or compressed', () => {
	const written = v6('fd7a', '115c', 'a1e0', 'ab12', '4843', 'cd96', '6258', 'b240');
	assert.deepEqual(findLiterals(`[${written}]:8787`), [{ line: 1, column: 2, literal: written }]);
	assert.equal(findLiterals(written.toUpperCase()).length, 1);
	for (const short of [
		v6('fd7a', '115c', 'a1e0', '', 'e601', 'aa35'),
		v6('fd7a', '115c', 'a1e0', '', '1'),
	]) {
		assert.equal(findLiterals(`http://[${short}]:8787`).length, 1, short);
	}
	assert.equal(findLiterals(`${v6('fd7a', '115c', 'a1e0', '', '5')}/128`).length, 1);
});

test("the IPv6 range, its prefix and the tests' one address pass", () => {
	for (const text of [
		`${v6('fd7a', '115c', 'a1e0', '')}:/48`,
		`(${v6('fd7a', '115c', 'a1e0', '')}:)`,
		`"${v6('fd7a', '115c', 'a1e0', '', '5')}"`,
		`${v6('FD7A', '115C', 'A1E0', '', '5')}`,
	]) {
		assert.deepEqual(findLiterals(text), [], text);
	}
});

test('an address after a host-name label, or with escaped dots, is still found', () => {
	for (const prefix of ['host.', 'host1.', 'a-1.']) {
		const text = `${prefix}${PLANTED}`;
		assert.deepEqual(findLiterals(text), [
			{ line: 1, column: prefix.length + 1, literal: PLANTED },
		]);
	}
	const once = PLANTED.replaceAll('.', '\\.');
	const twice = PLANTED.replaceAll('.', '\\\\.');
	assert.deepEqual(findLiterals(`/${once}:8787/`), [{ line: 1, column: 2, literal: PLANTED }]);
	assert.deepEqual(findLiterals(`new RegExp("${twice}")`), [
		{ line: 1, column: 13, literal: PLANTED },
	]);
	assert.deepEqual(findLiterals(ip(100, 64, 0, 1).replaceAll('.', '\\\\.')), []);
});

test('a numeric label before the address marks a version, not an address', () => {
	for (const text of [`1.${PLANTED}`, `v2.${PLANTED}`, `(1.${PLANTED})`, `${PLANTED}.5`]) {
		assert.deepEqual(findLiterals(text), [], text);
	}
	assert.equal(findLiterals(`${PLANTED}.nip.io`).length, 1);
});

test('the scan of a repository fails on a planted address and names the file', () => {
	const root = repo({
		'docs/runbook.md': `Reach it at http://${PLANTED}:8787.\n`,
		'src/ok.ts': `export const edge = '${ip(100, 64, 0, 1)}';\n`,
	});
	const out = quiet();
	assert.equal(run(['--root', root], out), 1);
	assert.equal(out.lines[0], `docs/runbook.md:1:20: ${PLANTED}`);
	assert.match(out.lines.at(-1), /FACTORY_GATEWAY_URL/);
});

test('the same repository passes once the address is gone', () => {
	const root = repo({ 'docs/runbook.md': 'Reach it at "$FACTORY_GATEWAY_URL".\n' });
	assert.equal(run(['--root', root], quiet()), 0);
});

test('only tracked files are scanned, and binary files are skipped', () => {
	const root = repo({ 'docs/a.md': 'clean\n', 'img/logo.bin': Buffer.from([0, 1, 2]) });
	writeFileSync(join(root, 'docs/untracked.md'), `${PLANTED}\n`);
	writeFileSync(
		join(root, 'img/logo.bin'),
		Buffer.concat([Buffer.from([0]), Buffer.from(PLANTED)])
	);
	execFileSync('git', ['add', 'img/logo.bin'], { cwd: root });
	assert.equal(run(['--root', root], quiet()), 0);
});

test('named files are scanned whether or not git tracks them; missing ones are skipped', () => {
	const root = repo({ 'docs/a.md': 'clean\n' });
	writeFileSync(join(root, 'staged.md'), `${PLANTED}\n`);
	assert.equal(run(['staged.md', 'gone.md'], { cwd: root, ...quiet() }), 1);
	assert.equal(run(['docs/a.md', 'gone.md'], { cwd: root, ...quiet() }), 0);
});

test('a repository with nothing tracked fails rather than passing on no scan', () => {
	const root = repo({});
	assert.equal(run(['--root', root], quiet()), 1);
});

test('a bad argument exits 2', () => {
	assert.equal(run(['--root'], quiet()), 2);
	assert.equal(run(['--fast'], quiet()), 2);
});

test('run as a script, the exit code is the result', () => {
	const root = repo({ 'a.md': `${PLANTED}\n` });
	const result = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /a\.md:1:1/);
});

test("this repository's tracked files hold no tailnet address", () => {
	const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr);
});

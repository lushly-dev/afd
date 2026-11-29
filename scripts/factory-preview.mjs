#!/usr/bin/env node
/**
 * Serve AFD's static site (`site/`) from a checkout on an ephemeral localhost port that stops
 * automatically after --stop-after seconds, for botcore-factory `pr-preview` (lushly-dev/afd#3278).
 *
 * Usage:
 *   node scripts/factory-preview.mjs --worktree <dir> [--stop-after <seconds>]
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSiteServer } from './factory-site-server.mjs';

function parseArgs(argv) {
	const out = { worktree: '', stopAfter: 1800, serve: false };
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === '--worktree' && argv[i + 1]) out.worktree = argv[++i];
		else if (flag === '--stop-after' && argv[i + 1]) out.stopAfter = Number(argv[++i]) || 1800;
		else if (flag === '--serve') out.serve = true;
	}
	if (!out.worktree) {
		throw new Error('Usage: factory-preview.mjs --worktree <dir> [--stop-after <seconds>]');
	}
	return out;
}

async function runServer(siteDir, stopAfter) {
	const base = resolve(siteDir);
	if (!existsSync(base)) {
		process.stderr.write(`site/ directory not found at ${base}\n`);
		process.exit(1);
	}
	const { server, port } = await startSiteServer(base, '127.0.0.1');
	process.stdout.write(
		`${JSON.stringify({ url: `http://localhost:${port}`, pid: process.pid })}\n`
	);
	const timer = setTimeout(() => {
		server.close(() => process.exit(0));
	}, Math.max(1, stopAfter) * 1000);
	timer.unref();
}

function spawnDetached(worktree, stopAfter) {
	const script = fileURLToPath(import.meta.url);
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			process.execPath,
			[script, '--serve', '--worktree', worktree, '--stop-after', String(stopAfter)],
			{
				detached: true,
				windowsHide: true,
				stdio: ['ignore', 'pipe', 'pipe'],
			}
		);
		let stdout = '';
		let stderr = '';
		const timeout = setTimeout(() => {
			rejectPromise(new Error('Preview server did not report a URL within 10s'));
		}, 10000);

		child.stdout.on('data', (chunk) => {
			stdout += chunk.toString('utf8');
			const newline = stdout.indexOf('\n');
			if (newline !== -1) {
				clearTimeout(timeout);
				const line = stdout.slice(0, newline).trim();
				child.stdout.destroy();
				child.stderr.destroy();
				child.unref();
				resolvePromise(line);
			}
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk.toString('utf8');
		});
		child.on('error', (err) => {
			clearTimeout(timeout);
			rejectPromise(err);
		});
		child.on('exit', (code) => {
			clearTimeout(timeout);
			rejectPromise(new Error(stderr.trim() || `Preview server exited with code ${code}`));
		});
	});
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const siteDir = join(resolve(args.worktree), 'site');
	if (args.serve) {
		await runServer(siteDir, args.stopAfter);
		return;
	}
	const line = await spawnDetached(args.worktree, args.stopAfter);
	process.stdout.write(`${line}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((err) => {
		process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(1);
	});
}

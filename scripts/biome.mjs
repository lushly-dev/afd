/** Give Biome literal paths so it never discovers a second root in a foreign worktree. */
import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkoutStatus } from './affected/worktrees.mjs';

const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const { roots, conflicts } = checkoutStatus(git);
if (conflicts.length) {
	console.error(
		`Cannot safely lint the nested repository at ${conflicts[0]}. Check its Git registration and AFD tracked paths.`
	);
	process.exit(1);
}

// Expand only ancestors of an excluded root. Keep ordinary siblings, including
// untracked files. Prefix with ./ so no filename becomes an option.
function paths(dir) {
	if (roots.includes(dir)) return [];
	const prefix = dir ? `${dir}/` : '';
	if (!roots.some((path) => path.startsWith(prefix))) return [dir ? `./${dir}` : '.'];
	return readdirSync(dir || '.')
		.filter((name) => name !== '.git')
		.flatMap((name) => paths(prefix + name));
}

const inputs = paths('');
if (!inputs.length) throw new Error('No paths to check');
const cli = fileURLToPath(import.meta.resolve('@biomejs/biome/bin/biome'));
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2), ...inputs], {
	stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;

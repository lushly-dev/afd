// Vitest 5 applies VITEST_MAX_WORKERS after maxWorkers and fileParallelism: false.
// Keep the browser-free test configs' ceilings, including the host's 32 port bands.
export const limits = {
	'@lushly-dev/loam-identity': 1,
	'@lushly-dev/specimen': 2,
	'@lushly-dev/specimen-afd': 2,
	'@lushly-dev/specimen-cli': 2,
	'@lushly-dev/loam-kernel': 4,
	'@lushly-dev/loam-host': 32,
};
const limit = limits[process.env.npm_package_name];
if (Number(process.env.VITEST_MAX_WORKERS) > limit) {
	process.env.VITEST_MAX_WORKERS = String(limit);
}

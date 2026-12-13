// Single-command tool bridge for the Phase D agent measure (matches vercel-labs/ui tool.mjs).
const [port, tool, ...args] = process.argv.slice(2);
const response = await fetch(`http://127.0.0.1:${port}`, {
	method: 'POST',
	headers: { authorization: `Bearer ${process.env.AGENT_BENCHMARK_TOKEN ?? ''}` },
	body: JSON.stringify({ tool, args }),
});
process.stdout.write(`${await response.text()}\n`);

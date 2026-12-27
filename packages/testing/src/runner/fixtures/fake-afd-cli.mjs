#!/usr/bin/env node

const args = process.argv.slice(2);
const [subcommand, command, ...options] = args;
const input = options[0]?.startsWith('{') ? options.shift() : undefined;
const formatIndex = options.indexOf('--format');
const connectIndex = options.indexOf('--connect');
const transportIndex = options.indexOf('--transport');
const validTransports = new Set(['http', 'sse']);

if (
	subcommand !== 'call' ||
	formatIndex < 0 ||
	options[formatIndex + 1] !== 'json' ||
	connectIndex < 0 ||
	options[connectIndex + 1] !== 'http://test.example/mcp' ||
	(transportIndex >= 0 && !validTransports.has(options[transportIndex + 1]))
) {
	console.error(`unexpected arguments: ${JSON.stringify(args)}`);
	process.exit(64);
}

if (command === 'echo-args') {
	console.log(JSON.stringify({ success: true, data: { args } }));
	process.exit(0);
}

if (command === 'malformed') {
	console.log('not json');
	process.exit(0);
}

if (command === 'with-messages') {
	const result = JSON.stringify({ success: true, data: { title: 'Use {name}' } }, null, 2);
	console.log(`Starting\n${result}\nDone`);
	process.exit(0);
}

if (command === 'multiple-results') {
	console.log('{"success":true}\n{"success":false}');
	process.exit(0);
}

if (command === 'hang') {
	// Never answers: used to check that timeouts kill the process
	setInterval(() => {}, 1000);
} else {
	respond();
}

function respond() {
	const parsedInput = input ? JSON.parse(input) : {};
	const success = command !== 'fail-command';
	console.log(
		JSON.stringify(
			success
				? { success: true, data: parsedInput }
				: {
						success: false,
						error: { code: 'EXPECTED_FAILURE', message: 'Expected failure', suggestion: 'Retry' },
					}
		)
	);
	process.exit(success ? 0 : 1);
}

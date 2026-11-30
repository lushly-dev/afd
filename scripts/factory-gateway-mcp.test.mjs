import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
	checkGatewayEnv,
	handleUnconfiguredRpc,
	serveUnconfigured,
} from './factory-gateway-mcp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, 'factory-gateway-mcp.mjs');

test('checkGatewayEnv refuses missing variables with suggestion and both token var names', () => {
	const checked = checkGatewayEnv({});
	assert.equal(checked.ok, false);
	assert.equal(checked.result.success, false);
	assert.equal(checked.result.error.code, 'MISSING_CONFIG');
	assert.match(checked.result.error.suggestion, /docs\/operations\/factory-gateway\.md/);
	assert.deepEqual(checked.result.error.details.missing, [
		'FACTORY_GATEWAY_URL',
		'FACTORY_GATEWAY_ROUTE',
		'FACTORY_GATEWAY_TOKEN_FILE',
		'FACTORY_GATEWAY_TOKEN',
	]);
});

test('checkGatewayEnv refuses unreadable, empty, and unsafe tokens without echoing them', () => {
	const missingFile = checkGatewayEnv(
		{
			FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787',
			FACTORY_GATEWAY_ROUTE: 'session',
			FACTORY_GATEWAY_TOKEN_FILE: '/nonexistent/token',
		},
		() => {
			const err = new Error('ENOENT');
			err.code = 'ENOENT';
			throw err;
		}
	);
	assert.equal(missingFile.ok, false);
	assert.equal(missingFile.result.error.code, 'TOKEN_UNREADABLE');

	const emptyFile = checkGatewayEnv(
		{
			FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787',
			FACTORY_GATEWAY_ROUTE: 'session',
			FACTORY_GATEWAY_TOKEN_FILE: '/tmp/empty.token',
		},
		() => '  \n'
	);
	assert.equal(emptyFile.ok, false);
	assert.equal(emptyFile.result.error.code, 'TOKEN_UNREADABLE');

	const secret = 'bct_bad\ntoken_secret';
	const badToken = checkGatewayEnv({
		FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787',
		FACTORY_GATEWAY_ROUTE: 'session',
		FACTORY_GATEWAY_TOKEN: secret,
	});
	assert.equal(badToken.ok, false);
	assert.equal(badToken.result.error.code, 'INVALID_CONFIG');
	assert.ok(!JSON.stringify(badToken).includes('token_secret'));
});

test('checkGatewayEnv rejects credential-bearing, query, fragment, trailing delimiters, and non-http URLs', () => {
	for (const badUrl of [
		'file:///etc/passwd',
		'http://user:supersecret@127.0.0.1:8787',
		'http://127.0.0.1:8787?foo=bar',
		'http://127.0.0.1:8787#frag',
		'http://127.0.0.1:8787?',
		'http://127.0.0.1:8787#',
	]) {
		const checked = checkGatewayEnv({
			FACTORY_GATEWAY_URL: badUrl,
			FACTORY_GATEWAY_ROUTE: 'session',
			FACTORY_GATEWAY_TOKEN: 'bct_ok',
		});
		assert.equal(checked.ok, false, badUrl);
		assert.equal(checked.result.error.code, 'INVALID_CONFIG', badUrl);
		assert.ok(!JSON.stringify(checked).includes('supersecret'));
	}
});

test('checkGatewayEnv accepts valid env with token file', () => {
	const checked = checkGatewayEnv(
		{
			FACTORY_GATEWAY_URL: 'http://127.0.0.1:8787',
			FACTORY_GATEWAY_ROUTE: 'session',
			FACTORY_GATEWAY_TOKEN_FILE: join('/tmp', 'session.token'),
		},
		() => 'bct_valid_token\n'
	);
	assert.deepEqual(checked, { ok: true });
});

test('unconfigured stdio stub answers initialize, server/discover, tools/list, and tools/call', async () => {
	const checked = checkGatewayEnv({});
	const modernState = { protocolVersion: null };
	const discover = handleUnconfiguredRpc(
		{
			jsonrpc: '2.0',
			id: 1,
			method: 'server/discover',
			params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
		},
		checked.result,
		modernState
	);
	assert.deepEqual(discover.result.supportedVersions, [
		'2026-07-28',
		'2025-11-25',
		'2025-06-18',
		'2025-03-26',
	]);
	assert.equal(discover.result.cacheScope, 'private');
	assert.equal(discover.result.ttlMs, 0);
	assert.equal(discover.result.resultType, 'complete');
	assert.match(discover.result.instructions, /MISSING_CONFIG/);

	const modernList = handleUnconfiguredRpc(
		{ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
		checked.result,
		modernState
	);
	assert.equal(modernList.result.tools[0].name, 'gateway-setup');
	assert.equal(modernList.result.cacheScope, 'private');
	assert.equal(modernList.result.ttlMs, 0);
	assert.equal(modernList.result.resultType, 'complete');

	const modernCall = handleUnconfiguredRpc(
		{
			jsonrpc: '2.0',
			id: 3,
			method: 'tools/call',
			params: { name: 'gateway-setup', arguments: {} },
		},
		checked.result,
		modernState
	);
	assert.equal(modernCall.result.isError, true);
	assert.equal(modernCall.result.resultType, 'complete');

	const input = new PassThrough();
	const output = new PassThrough();
	let collected = '';
	output.on('data', (chunk) => {
		collected += chunk.toString('utf8');
	});
	const serving = serveUnconfigured(checked.result, input, output);
	input.write(
		`${JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: { protocolVersion: '2025-03-26' },
		})}\n`
	);
	input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
	input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
	input.write(
		`${JSON.stringify({
			jsonrpc: '2.0',
			id: 3,
			method: 'tools/call',
			params: { name: 'gateway-setup', arguments: {} },
		})}\n`
	);
	input.end();
	await serving;

	const replies = collected
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
	assert.deepEqual(
		replies.map((r) => r.id),
		[1, 2, 3]
	);
	assert.match(replies[0].result.instructions, /docs\/operations\/factory-gateway\.md/);
	assert.equal(replies[1].result.tools[0].name, 'gateway-setup');
	assert.equal(replies[2].result.isError, true);
	assert.equal(replies[2].result.structuredContent.error.code, 'MISSING_CONFIG');
});

test('launcher script serves missing-config stub over stdio without invoking uv', async () => {
	const child = spawn(process.execPath, [SCRIPT], {
		env: { PATH: process.env.PATH ?? '' },
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	let stdout = '';
	let stderr = '';
	child.stdout.on('data', (chunk) => {
		stdout += chunk.toString('utf8');
	});
	child.stderr.on('data', (chunk) => {
		stderr += chunk.toString('utf8');
	});
	child.stdin.write(
		`${JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: { protocolVersion: '2025-03-26' },
		})}\n`
	);
	child.stdin.write(
		`${JSON.stringify({
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: { name: 'gateway-setup', arguments: {} },
		})}\n`
	);
	child.stdin.end();
	const code = await new Promise((resolveExit) => child.on('exit', resolveExit));
	assert.equal(code, 0, stderr);
	assert.equal(stderr, '');
	const replies = stdout
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line));
	assert.equal(replies.length, 2);
	assert.match(replies[0].result.instructions, /MISSING_CONFIG/);
	assert.equal(replies[1].result.isError, true);
	assert.equal(replies[1].result.structuredContent.error.code, 'MISSING_CONFIG');
});

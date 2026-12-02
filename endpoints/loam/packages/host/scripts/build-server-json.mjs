/**
 * Generates `endpoints/loam/packages/host/server.json` from `@lushly-dev/loam-host`'s `package.json`
 * version (phase 6 specification, section 11.4). Run by `pnpm -F @lushly-dev/loam-host build`.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PACKAGE_JSON = join(PACKAGE_ROOT, 'package.json');
const SERVER_JSON = join(PACKAGE_ROOT, 'server.json');

const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'));
if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
	throw new Error(`${PACKAGE_JSON} must declare a non-empty string version.`);
}

const serverJson = {
	$schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
	name: 'io.github.lushly-dev/loam',
	title: 'Loam',
	description:
		"An agent-first application shell: a workspace's projects, members and apps as MCP tools",
	version: pkg.version,
	packages: [
		{
			registryType: 'oci',
			identifier: `ghcr.io/lushly-dev/loam-host:${pkg.version}`,
			transport: {
				type: 'streamable-http',
				url: 'https://{host}/mcp',
			},
		},
	],
};

writeFileSync(SERVER_JSON, `${JSON.stringify(serverJson, null, '\t')}\n`, 'utf8');

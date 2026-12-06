#!/usr/bin/env node

/**
 * @fileoverview CLI entry point
 */

import { runCli } from './cli.js';
import { closeClient } from './connection.js';

try {
	await runCli();
} finally {
	// Commands leave their client connected; an open SSE stream would keep the
	// process alive forever after the result is printed.
	await closeClient();
}

/**
 * The interactive bench: the index and preview pages `specimen build` writes, served by Vite's dev
 * server from the project's sources, so an edit shows on the next load without a rebuild.
 */
import { type LoadedConfig, loadConfig } from './config.js';
import type { SpecimenHostError } from './host.js';
import { missingBuildPeer } from './optional-peers.js';
import type { BenchOptions } from './types.js';

export interface ServeOptions extends Pick<BenchOptions, 'root' | 'configFile'> {
	/** The TCP port; `0`, the default, takes any free one. A port in use fails instead of moving. */
	port?: number;
	/**
	 * The interface to bind; `127.0.0.1` by default. Another address serves the project's source
	 * files to whoever can reach it.
	 */
	host?: string;
	/** A configuration that failed to load again after an edit; the last good catalog stays served. */
	onReloadError?: (error: Error) => void;
}

export interface SpecimenServer {
	/** The index page's origin, such as `http://127.0.0.1:5173`; a case opens at `/specimen.html`. */
	url: string;
	host: string;
	port: number;
	/** Stop serving and remove the bench's temporary files. */
	close(): Promise<void>;
}

function invalid(message: string, suggestion: string): SpecimenHostError {
	const error: SpecimenHostError = new Error(message);
	error.code = 'VALIDATION_ERROR';
	error.suggestion = suggestion;
	return error;
}

/**
 * Serve the bench interactively from the project at `options.root`. Vite rebuilds a changed source
 * module on its next request; a change to the configuration, a story file or the set of files
 * reloads the configuration, and the open page reloads when its catalog changed. A fixed port in
 * use fails with `PORT_IN_USE`. Vite's default `fs.deny` (`.env`, keys, `.npmrc`, `.git`) and the
 * private `.specimen` store are never served.
 */
export async function serveSpecimens(options: ServeOptions): Promise<SpecimenServer> {
	const port = options.port ?? 0;
	if (!Number.isInteger(port) || port < 0 || port > 65_535)
		throw invalid(
			`The bench's port must be an integer from 0 to 65535, not ${String(port)}`,
			'Pass a port from 1 to 65535, or 0 (the default) for any free port'
		);
	// Node binds every interface for an empty host, which would widen the default silently.
	if (options.host !== undefined && !options.host.trim())
		throw invalid(
			'The bench host must name an address; an empty one binds every interface',
			'Omit the host to bind 127.0.0.1, or name the address to bind'
		);
	const load = (): Promise<LoadedConfig> =>
		loadConfig({
			root: options.root,
			...(options.configFile === undefined ? {} : { configFile: options.configFile }),
		});
	const config = await load();
	const { startBenchServer } = await import('./vite.js').catch((error: unknown) => {
		throw missingBuildPeer(error, 'serve') ?? error;
	});
	const onReloadError = options.onReloadError;
	const server = await startBenchServer(config, {
		port,
		...(options.host === undefined ? {} : { host: options.host }),
		reload: {
			load,
			...(onReloadError
				? {
						onError: (error: unknown) =>
							onReloadError(error instanceof Error ? error : new Error(String(error))),
					}
				: {}),
		},
	});
	const address = new URL(server.url);
	return {
		url: server.url,
		host: address.hostname.replace(/^\[|\]$/g, ''),
		port: Number(address.port),
		close: () => server.close(),
	};
}

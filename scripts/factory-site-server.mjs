/**
 * Shared static HTTP server for AFD's `site/` directory, used by `factory-screens.mjs` and
 * `factory-preview.mjs` (lushly-dev/afd#3278).
 *
 * Security: the server indexes the regular files under the site directory once, at start, and
 * answers only by looking a request's path up in that index, so no request value ever reaches
 * a filesystem call. A symlink that leaves the directory is never indexed. A malformed
 * percent-encoding is a 400, a path not in the index a 404, and a read error a 500.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, relative, resolve, sep } from 'node:path';

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.woff2': 'font/woff2',
	'.txt': 'text/plain; charset=utf-8',
	'.xml': 'application/xml; charset=utf-8',
};

function isInside(candidate, root) {
	return candidate === root || candidate.startsWith(root + sep);
}

/** Every regular file under `root`, keyed by its `/`-separated path relative to `root`. */
export function indexSite(root) {
	const files = new Map();
	const walk = (dir) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			let real;
			try {
				real = lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
			} catch {
				continue; // A dangling link.
			}
			if (!isInside(real, root)) continue;
			const stat = statSync(real);
			if (stat.isDirectory()) walk(path);
			else if (stat.isFile()) files.set(relative(root, path).split(sep).join('/'), real);
		}
	};
	walk(root);
	return files;
}

function send(res, code, text) {
	res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
	res.end(text);
}

export function createSiteServer(siteDir) {
	const files = indexSite(realpathSync(resolve(siteDir)));
	return createServer((req, res) => {
		let decoded;
		try {
			decoded = decodeURIComponent((req.url || '/').split('?')[0]);
		} catch {
			send(res, 400, 'Bad Request');
			return;
		}
		const key = decoded.replace(/^\/+|\/+$/g, '');
		const file = files.get(key || 'index.html') ?? files.get(`${key}/index.html`);
		if (file === undefined) {
			send(res, 404, 'Not Found');
			return;
		}
		try {
			const body = readFileSync(file);
			res.writeHead(200, {
				'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
			});
			res.end(body);
		} catch {
			send(res, 500, 'Internal Server Error');
		}
	});
}

export function startSiteServer(siteDir, host = '127.0.0.1') {
	return new Promise((resolvePromise, rejectPromise) => {
		const server = createSiteServer(siteDir);
		server.on('error', rejectPromise);
		server.listen(0, host, () => {
			const addr = server.address();
			if (!addr || typeof addr === 'string') {
				rejectPromise(new Error('Could not bind static server'));
				return;
			}
			resolvePromise({ server, port: addr.port, url: `http://${host}:${addr.port}` });
		});
	});
}

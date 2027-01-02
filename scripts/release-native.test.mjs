import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { availableParallelism, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import test, { after, describe } from 'node:test';
import { bashCommand, python3 } from './release/exec-tool.mjs';

const TEST_CONCURRENCY = Math.max(2, Math.min(availableParallelism(), 6));
const PYTHON_POOL_SIZE = Math.max(2, Math.min(availableParallelism(), 4));

function runAsync(command, args, options = {}) {
	return new Promise((resolveRun) => {
		const { input, ...execOptions } = options;
		const child = execFile(
			command,
			args,
			{ encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...execOptions },
			(error, stdout, stderr) => {
				resolveRun({
					status: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
					stdout,
					stderr,
				});
			}
		);
		if (child.stdin) {
			child.stdin.on('error', () => {});
			child.stdin.end(input);
		}
	});
}

const guard = resolve('scripts/release-native.py');
const packer = resolve('scripts/pack-umbel-release.py');
const inventory = JSON.parse(readFileSync('scripts/release/inventory.json', 'utf8'));
const umbelTargets = JSON.parse(readFileSync('scripts/release/umbel-targets.json', 'utf8'));

/**
 * Persistent Python worker serving release-native.py, pack-umbel-release.py, archive writers,
 * and isolated snippet calls over NDJSON without paying Python startup cost per test case.
 * Protocol fds are duplicated and marked non-inheritable so child processes (e.g. git) cannot
 * read from or corrupt the framing pipes. Snippets that monkey-patch stdlib modules or other
 * process-wide state (such as the native smoke cleanup test) must run in isolated subprocesses.
 */
const pythonWorkerScript = `
import base64, importlib.util, io, json, os, pathlib, struct, sys, tarfile, traceback, zipfile, zlib

_proto_in_fd = os.dup(0)
_proto_out_fd = os.dup(1)
os.set_inheritable(_proto_in_fd, False)
os.set_inheritable(_proto_out_fd, False)
_devnull_in = os.open(os.devnull, os.O_RDONLY)
os.dup2(_devnull_in, 0)
os.close(_devnull_in)
os.dup2(2, 1)
_proto_in = os.fdopen(_proto_in_fd, 'rb', closefd=True)
_proto_out = os.fdopen(_proto_out_fd, 'wb', closefd=True)
_orig_stdin = sys.stdin
_orig_stdout = sys.stdout
_orig_stderr = sys.stderr

_guard_path = sys.argv[1]
_packer_path = sys.argv[2]

def _load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, pathlib.Path(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

_guard_mod = _load_module('release_native', _guard_path)
_packer_mod = _load_module('pack_umbel_release', _packer_path)

def _write_archive(spec):
    mode = spec.get('mode', 'w:gz')
    if spec['file'].endswith(('.whl', '.zip')):
        with zipfile.ZipFile(spec['file'], 'w') as archive:
            for entry in spec['entries']:
                info = zipfile.ZipInfo(entry['name'])
                # Preserve exact member names on Windows, where ZipInfo.__init__
                # otherwise rewrites os.sep ("\\\\") to "/", and on all platforms
                # where it truncates at NUL.
                info.filename = entry['name']
                if 'unicodePath' in entry:
                    crc_source = (
                        entry['unicodePathCrcName'].encode('utf-8')
                        if 'unicodePathCrcName' in entry
                        else info._encodeFilenameFlags()[0]
                    )
                    up_bytes = entry['unicodePath'].encode('utf-8')
                    info.extra += (
                        struct.pack('<HHBL', 0x7075, 5 + len(up_bytes), 1, zlib.crc32(crc_source))
                        + up_bytes
                    )
                if entry.get('linkname'):
                    info.create_system = 3
                    info.external_attr = (0o120777 << 16)
                    archive.writestr(info, entry['linkname'].encode())
                else:
                    data = base64.b64decode(entry['b64']) if 'b64' in entry else entry['text'].encode()
                    if 'externalAttr' in entry:
                        info.create_system = entry.get('createSystem', 3)
                        info.external_attr = entry['externalAttr']
                    elif 'mode' in entry:
                        info.create_system = 3
                        info.external_attr = ((0o100000 | entry['mode']) << 16)
                    archive.writestr(info, data)
    else:
        with tarfile.open(spec['file'], mode) as archive:
            for entry in spec['entries']:
                member = tarfile.TarInfo(entry['name'])
                if entry.get('linkname'):
                    member.type = tarfile.SYMTYPE
                    member.linkname = entry['linkname']
                    archive.addfile(member)
                else:
                    data = base64.b64decode(entry['b64']) if 'b64' in entry else entry['text'].encode()
                    member.size = len(data)
                    if 'mode' in entry:
                        member.mode = entry['mode']
                    archive.addfile(member, io.BytesIO(data))

def _pack_extra_field(header_id, data):
    return struct.pack('<HH', header_id, len(data)) + data

def _pack_unicode_path(spec, default_raw_name):
    raw_for_crc = (
        base64.b64decode(spec['crcInputB64'])
        if 'crcInputB64' in spec
        else default_raw_name
    )
    crc = spec.get('crc', zlib.crc32(raw_for_crc) & 0xFFFFFFFF)
    version = spec.get('version', 1)
    if 'nameB64' in spec:
        payload_name = base64.b64decode(spec['nameB64'])
    else:
        payload_name = spec['name'].encode('utf-8')
    return _pack_extra_field(0x7075, struct.pack('<BL', version, crc) + payload_name)

def _build_extra(entry, default_raw_name, extra_key, up_key):
    out = b''
    if extra_key in entry:
        out += base64.b64decode(entry[extra_key])
    for up in entry.get(up_key, []):
        out += _pack_unicode_path(up, default_raw_name)
    return out

def _write_raw_zip(spec):
    local_chunks = []
    central_chunks = []
    offset = 0
    for entry in spec['entries']:
        cd_name = (
            base64.b64decode(entry['cdNameB64'])
            if 'cdNameB64' in entry
            else entry['name'].encode('utf-8')
        )
        lfh_name = (
            base64.b64decode(entry['lfhNameB64'])
            if 'lfhNameB64' in entry
            else cd_name
        )
        cd_flags = entry.get('cdFlags', 0)
        lfh_flags = entry.get('lfhFlags', cd_flags)
        cd_extra = _build_extra(entry, cd_name, 'cdExtraB64', 'cdUnicodePaths')
        if 'lfhExtraB64' in entry or 'lfhUnicodePaths' in entry:
            lfh_extra = _build_extra(entry, lfh_name, 'lfhExtraB64', 'lfhUnicodePaths')
        else:
            lfh_extra = cd_extra
        data = base64.b64decode(entry['b64']) if 'b64' in entry else entry.get('text', '').encode('utf-8')
        crc = zlib.crc32(data) & 0xFFFFFFFF
        size = len(data)
        create_system = entry.get('createSystem', 3)
        if 'externalAttr' in entry:
            external_attr = entry['externalAttr']
        elif 'mode' in entry:
            external_attr = ((0o100000 | entry['mode']) << 16)
        else:
            external_attr = 0
        lfh = struct.pack(
            '<4sHHHHHIIIHH',
            b'PK\\x03\\x04',
            20,
            lfh_flags,
            0,
            0,
            0,
            crc,
            size,
            size,
            len(lfh_name),
            len(lfh_extra),
        ) + lfh_name + lfh_extra + data
        local_chunks.append(lfh)
        cd = struct.pack(
            '<4sHHHHHHIIIHHHHHII',
            b'PK\\x01\\x02',
            (create_system << 8) | 20,
            20,
            cd_flags,
            0,
            0,
            0,
            crc,
            size,
            size,
            len(cd_name),
            len(cd_extra),
            0,
            0,
            0,
            external_attr,
            offset,
        ) + cd_name + cd_extra
        central_chunks.append(cd)
        offset += len(lfh)
    cd_bytes = b''.join(central_chunks)
    eocd = struct.pack(
        '<4sHHHHIIH',
        b'PK\\x05\\x06',
        0,
        0,
        len(central_chunks),
        len(central_chunks),
        len(cd_bytes),
        offset,
        0,
    )
    with open(spec['file'], 'wb') as fh:
        fh.write(b''.join(local_chunks) + cd_bytes + eocd)

def _handle(req):
    op = req['op']
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    in_bytes = io.BytesIO((req.get('input') or '').encode('utf-8'))
    in_buf = io.TextIOWrapper(in_bytes, encoding='utf-8')
    orig_argv = sys.argv
    orig_path = list(sys.path)
    orig_cwd = os.getcwd()
    orig_env = dict(os.environ)
    env_overrides = req.get('env') or {}
    status = 0
    try:
        for k, v in env_overrides.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = str(v)
        if req.get('cwd'):
            os.chdir(req['cwd'])
        sys.stdin = in_buf
        sys.stdout = out_buf
        sys.stderr = err_buf
        if op == 'guard':
            sys.argv = [_guard_path, *(req.get('args') or [])]
            rc = _guard_mod.main()
            status = 0 if rc is None else int(rc)
        elif op == 'packer':
            sys.argv = [_packer_path, *(req.get('args') or [])]
            rc = _packer_mod.main()
            status = 0 if rc is None else int(rc)
        elif op == 'archive':
            _write_archive(req['spec'])
        elif op == 'raw_zip':
            _write_raw_zip(req['spec'])
        elif op == 'exec':
            sys.argv = ['-c', *(req.get('args') or [])]
            exec(compile(req['code'], '<test>', 'exec'), {'__name__': '__main__'})
        else:
            raise ValueError(f'Unknown worker op: {op}')
    except SystemExit as exc:
        if exc.code is None:
            status = 0
        elif isinstance(exc.code, int):
            status = exc.code
        else:
            err_buf.write(f'{exc.code}\\n')
            status = 1
    except Exception:
        traceback.print_exc(file=err_buf)
        status = 1
    finally:
        sys.stdin = _orig_stdin
        sys.stdout = _orig_stdout
        sys.stderr = _orig_stderr
        try:
            in_buf.detach()
        except Exception:
            pass
        sys.argv = orig_argv
        sys.path[:] = orig_path
        os.chdir(orig_cwd)
        for k in list(os.environ.keys()):
            if k not in orig_env:
                os.environ.pop(k, None)
        for k, v in orig_env.items():
            if os.environ.get(k) != v:
                os.environ[k] = v
    return {
        'id': req['id'],
        'status': status,
        'stdout': out_buf.getvalue(),
        'stderr': err_buf.getvalue(),
    }

for _raw_line in _proto_in:
    if not _raw_line.strip():
        continue
    _req = json.loads(_raw_line.decode('utf-8'))
    _resp = _handle(_req)
    _proto_out.write((json.dumps(_resp) + '\\n').encode('utf-8'))
    _proto_out.flush()
`;

function createPythonWorkerPool({ maxWorkers = PYTHON_POOL_SIZE } = {}) {
	const workers = [];
	const queue = [];
	let nextId = 1;
	let spawned = 0;
	let completedTotal = 0;
	let fatalError = null;
	let closing = false;

	function failQueue(error) {
		while (queue.length > 0) {
			queue.shift().reject(error);
		}
	}

	function spawnWorker() {
		const py = python3();
		const child = spawn(py.file, [...py.args, '-c', pythonWorkerScript, guard, packer], {
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		spawned += 1;
		const worker = {
			child,
			busy: false,
			completed: 0,
			current: null,
			decoder: new StringDecoder('utf8'),
			buf: '',
			stderrText: '',
			closed: false,
		};
		workers.push(worker);

		const removeWorker = () => {
			const idx = workers.indexOf(worker);
			if (idx >= 0) workers.splice(idx, 1);
		};

		const handleFailure = (message) => {
			if (worker.closed) return;
			worker.closed = true;
			removeWorker();
			const err = new Error(
				worker.stderrText ? `${message}\n${worker.stderrText.trim()}` : message
			);
			const active = worker.current;
			worker.current = null;
			worker.busy = false;
			if (active) active.reject(err);
			if (!closing) {
				if (completedTotal === 0 && worker.completed === 0) {
					fatalError = err;
					failQueue(err);
				} else {
					pump();
				}
			}
		};

		child.stdin.on('error', () => {});
		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk) => {
			worker.stderrText = (worker.stderrText + chunk).slice(-8192);
		});

		child.stdout.on('data', (chunk) => {
			if (worker.closed) return;
			worker.buf += worker.decoder.write(chunk);
			let nl = worker.buf.indexOf('\n');
			while (nl !== -1) {
				const line = worker.buf.slice(0, nl);
				worker.buf = worker.buf.slice(nl + 1);
				if (line.trim()) {
					let resp;
					try {
						resp = JSON.parse(line);
					} catch (parseErr) {
						handleFailure(`Python worker emitted invalid JSON: ${parseErr.message}`);
						child.kill();
						return;
					}
					const active = worker.current;
					if (active && resp.id !== active.id) {
						handleFailure(
							`Python worker response id mismatch: got ${resp.id}, expected ${active.id}`
						);
						child.kill();
						return;
					}
					worker.current = null;
					worker.busy = false;
					worker.completed += 1;
					completedTotal += 1;
					if (active) {
						active.resolve({
							status: resp.status,
							stdout: resp.stdout,
							stderr: resp.stderr,
						});
					}
					pump();
				}
				nl = worker.buf.indexOf('\n');
			}
		});

		child.on('error', (err) => {
			handleFailure(`Python worker spawn error: ${err.message}`);
		});
		child.on('close', (code, signal) => {
			if (closing) {
				worker.closed = true;
				removeWorker();
				return;
			}
			handleFailure(`Python worker exited unexpectedly (code=${code}, signal=${signal})`);
		});

		return worker;
	}

	function pump() {
		while (queue.length > 0 && !closing && !fatalError) {
			let worker = workers.find((w) => !w.busy && !w.closed);
			if (!worker && workers.length < maxWorkers) {
				worker = spawnWorker();
			}
			if (!worker) break;
			const item = queue.shift();
			worker.busy = true;
			worker.current = item;
			worker.child.stdin.write(`${JSON.stringify({ id: item.id, ...item.payload })}\n`);
		}
	}

	function call(op, fields = {}) {
		if (closing) return Promise.reject(new Error('Python worker pool is closed'));
		if (fatalError) return Promise.reject(fatalError);
		return new Promise((resolveCall, rejectCall) => {
			const id = nextId++;
			queue.push({ id, payload: { op, ...fields }, resolve: resolveCall, reject: rejectCall });
			pump();
		});
	}

	async function close() {
		closing = true;
		const closedErr = new Error('Python worker pool closed');
		failQueue(closedErr);
		const live = [...workers];
		for (const worker of live) {
			const active = worker.current;
			worker.current = null;
			worker.busy = false;
			if (active) active.reject(closedErr);
		}
		await Promise.all(
			live.map(
				(worker) =>
					new Promise((resolveExit) => {
						if (
							worker.closed ||
							worker.child.exitCode !== null ||
							worker.child.signalCode !== null
						) {
							resolveExit();
							return;
						}
						const timer = setTimeout(() => {
							worker.child.kill();
						}, 2_000);
						timer.unref?.();
						worker.child.once('close', () => {
							clearTimeout(timer);
							resolveExit();
						});
						try {
							worker.child.stdin.end();
						} catch {
							worker.child.kill();
						}
					})
			)
		);
	}

	return {
		guard: (args, opts = {}) => call('guard', { args, ...opts }),
		packer: (args, opts = {}) => call('packer', { args, ...opts }),
		archive: (spec) => call('archive', { spec }),
		rawZip: (spec) => call('raw_zip', { spec }),
		exec: (code, args = [], opts = {}) => call('exec', { code, args, ...opts }),
		stats: () => ({ spawned, active: workers.length, maxWorkers }),
		close,
	};
}

const pythonPool = createPythonWorkerPool();
after(async () => {
	await pythonPool.close();
});

function fakeElf(machine = 62, tag = '') {
	const buf = Buffer.alloc(64 + tag.length);
	buf[0] = 0x7f;
	buf[1] = 0x45;
	buf[2] = 0x4c;
	buf[3] = 0x46;
	buf[4] = 2; // 64-bit
	buf[5] = 1; // little-endian
	buf[6] = 1; // ELF version
	buf.writeUInt16LE(machine, 18); // EM_X86_64 = 62, EM_AARCH64 = 183
	if (tag) buf.write(tag, 64, 'utf8');
	return buf;
}

function fakeMachOUniversal(cpus = [0x0100000c, 0x01000007]) {
	const headerEnd = 8 + cpus.length * 20;
	const sliceSize = 64;
	const buf = Buffer.alloc(headerEnd + cpus.length * sliceSize);
	buf.writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC
	buf.writeUInt32BE(cpus.length, 4);
	cpus.forEach((cpu, idx) => {
		const entryOff = 8 + idx * 20;
		const sliceOff = headerEnd + idx * sliceSize;
		buf.writeUInt32BE(cpu, entryOff);
		buf.writeUInt32BE(0, entryOff + 4);
		buf.writeUInt32BE(sliceOff, entryOff + 8);
		buf.writeUInt32BE(sliceSize, entryOff + 12);
		buf.writeUInt32BE(14, entryOff + 16);
		buf.writeUInt32LE(0xfeedfacf, sliceOff); // MH_MAGIC_64
		buf.writeUInt32LE(cpu, sliceOff + 4);
	});
	return buf;
}

function fakePe32Plus(machine = 0x8664, optMagic = 0x020b) {
	const peOffset = 0x80;
	const optSize = 240;
	const buf = Buffer.alloc(peOffset + 24 + optSize);
	buf.write('MZ', 0, 'ascii');
	buf.writeUInt32LE(peOffset, 0x3c);
	buf.write('PE\0\0', peOffset, 'ascii');
	buf.writeUInt16LE(machine, peOffset + 4);
	buf.writeUInt16LE(optSize, peOffset + 20);
	buf.writeUInt16LE(optMagic, peOffset + 24);
	return buf;
}

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Each guard track, with versions around its fixture candidate for the progression cases. */
const tracks = {
	python: {
		unit: 'afd-python',
		route: 'pypi-tag',
		prefix: 'python-v',
		format: 'python',
		manifest: 'python/pyproject.toml',
		name: 'afd',
		version: '0.10.0',
		previous: '0.9.9',
		next: '0.10.1',
	},
	rust: {
		unit: 'afd-rust',
		route: 'crates-tag',
		prefix: 'rust-v',
		format: 'rust',
		manifest: 'packages/rust/Cargo.toml',
		name: 'afd',
		version: '0.2.1',
		previous: '0.2.0',
		next: '0.2.2',
	},
	botcore: {
		unit: 'botcore',
		route: 'pypi-botcore',
		prefix: 'botcore-v',
		format: 'python',
		manifest: 'endpoints/botcore/pyproject.toml',
		name: 'lushly-botcore',
		version: '0.6.0',
		previous: '0.5.0',
		next: '0.6.1',
	},
	umbel: {
		unit: 'umbel-first-party',
		route: 'github-release-oci',
		prefix: 'umbel-v',
		format: 'rust',
		manifest: 'endpoints/umbel/first-party/Cargo.toml',
		name: 'umbel-first-party',
		version: '0.1.0-preview.0',
		previous: '0.0.9',
		next: '0.1.0-preview.1',
		publishFalse: true,
	},
	umbelStore: {
		unit: 'umbel-store',
		route: 'crates-tag',
		prefix: 'umbel-store-v',
		format: 'rust',
		manifest: 'endpoints/umbel/store/Cargo.toml',
		name: 'umbel-store',
		version: '0.1.0',
		previous: '0.0.9',
		next: '0.1.1',
		publishList: true,
	},
	umbelSdk: {
		unit: 'umbel-sdk',
		route: 'crates-tag',
		prefix: 'umbel-sdk-v',
		format: 'rust',
		manifest: 'endpoints/umbel/sdk/Cargo.toml',
		name: 'umbel-sdk',
		version: '0.2.0',
		previous: '0.1.9',
		next: '0.2.1',
		publishList: true,
	},
};

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: 'utf8', ...options });
	assert.ifError(result.error);
	return result;
}

async function fixture(t, track = 'python', change = () => {}, candidateVersion, manifestName) {
	const root = mkdtempSync(join(tmpdir(), 'afd-native-boundary-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const {
		unit: id,
		route,
		prefix,
		format,
		manifest,
		name,
		publishFalse,
		publishList,
	} = tracks[track];
	const unit = structuredClone(inventory.units.find((item) => item.id === id));
	const selected = { units: [unit] };
	const targetsConfig = structuredClone(umbelTargets);
	change(unit, selected, targetsConfig);
	const version = candidateVersion ?? tracks[track].version;
	// Wheel and sdist file names and the sdist root use the normalized stem, metadata the name.
	const stem = `${name.replace(/[-_.]+/g, '_').toLowerCase()}-${version}`;
	const publishLine = publishFalse
		? 'publish = false\n'
		: publishList
			? 'publish = ["crates-io"]\n'
			: '';
	const manifestDir = manifest.slice(0, manifest.lastIndexOf('/'));
	const manifestText = `# name = "decoy"\n[${format === 'python' ? 'project' : 'package'}]\nname = '${manifestName ?? name}'\nversion = '${version}'\n${publishLine}`;
	function write(file, text) {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	}
	write(manifest, manifestText);
	write('scripts/release/inventory.json', JSON.stringify(selected));
	if (publishFalse) {
		write('scripts/release/umbel-targets.json', JSON.stringify(targetsConfig, null, 2));
		write('LICENSE', 'MIT Fixture License\n');
		write('endpoints/umbel/first-party/src/main.rs', 'fn main() {}\n');
	} else if (format === 'rust') {
		write(`${manifestDir}/src/lib.rs`, 'pub fn example() {}\n');
	}
	async function git(...args) {
		const result = await runAsync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args]);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	}
	await git('init', '-q');
	await git('add', '.');
	await git(
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=fixture@example.test',
		'commit',
		'-qm',
		'fixture'
	);
	const tag = `${prefix}${version}`;
	await git('tag', tag);
	// The publish checkout fetches main; the fixture's main is its one commit.
	await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
	const source = await git('rev-parse', 'HEAD');
	const artifacts = join(root, 'artifacts');
	mkdirSync(artifacts);
	const receipt = join(root, 'receipt.json');
	function check(extra = []) {
		return pythonPool.guard([
			'--root',
			root,
			'--unit',
			id,
			'--route',
			route,
			'--tag',
			tag,
			...extra,
		]);
	}
	async function archive(file, entries, mode = 'w:gz') {
		const result = await pythonPool.archive({ file: join(artifacts, file), entries, mode });
		assert.equal(result.status, 0, result.stderr);
	}
	function defaultBinaryFor(targetEntry, kind) {
		const tag = `${targetEntry.target}:${kind}`;
		switch (targetEntry.binaryFormat) {
			case 'elf-x86_64':
				return fakeElf(62, tag);
			case 'elf-aarch64':
				return fakeElf(183, tag);
			case 'macho-universal':
				return fakeMachOUniversal();
			case 'pe32plus-x86_64':
				return fakePe32Plus();
			default:
				throw new Error(`Unsupported test binaryFormat: ${targetEntry.binaryFormat}`);
		}
	}
	async function umbelArtifacts({
		binaryBytesByTarget = {},
		hookBytesByTarget = {},
		omitHookTarget = null,
		binaryMode = 0o755,
		licenseText = 'MIT Fixture License\n',
		readmeText = '# umbel\n',
		tarExtraByTarget = {},
		ociBinaryBytesByPlatform = {},
		ociExtraLayersByPlatform = {},
		ociLayout = 'nested-index',
		ociConfigOverridesByPlatform = {},
		ociLayerMode = 'w',
		ociOmitPlatform = null,
		tamperBlobDigest = false,
		badTarShaTarget = null,
		badSums = false,
		badOciSha = false,
	} = {}) {
		const enabled = targetsConfig.targets.filter((entry) => entry.enabled);
		const sumsLines = [];
		const linuxBinaries = {};
		const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');

		const targetArchiveJobs = enabled.map((entry) => {
			const archiveRoot = `${targetsConfig.archivePrefix}-${version}-${entry.target}`;
			const archiveName = `${archiveRoot}.${entry.archiveFormat}`;
			const suffix = entry.exeSuffix;
			const binBytes = binaryBytesByTarget[entry.target] ?? defaultBinaryFor(entry, 'first-party');
			const hookBytes = hookBytesByTarget[entry.target] ?? defaultBinaryFor(entry, 'hook');
			const entries = [
				{
					name: `${archiveRoot}/umbel-first-party${suffix}`,
					b64: binBytes.toString('base64'),
					mode: binaryMode,
				},
				{ name: `${archiveRoot}/LICENSE`, text: licenseText, mode: 0o644 },
				{ name: `${archiveRoot}/README.md`, text: readmeText, mode: 0o644 },
				...(tarExtraByTarget[entry.target] ?? []),
			];
			if (omitHookTarget !== entry.target) {
				entries.push({
					name: `${archiveRoot}/umbel-hook${suffix}`,
					b64: hookBytes.toString('base64'),
					mode: binaryMode,
				});
			}
			if (entry.ociPlatform) {
				linuxBinaries[`${entry.ociPlatform.os}/${entry.ociPlatform.architecture}`] = binBytes;
			}
			return {
				entry,
				archiveName,
				writePromise: archive(archiveName, entries, entry.archiveFormat === 'zip' ? 'zip' : 'w:gz'),
			};
		});
		await Promise.all(targetArchiveJobs.map((job) => job.writePromise));
		for (const { entry, archiveName } of targetArchiveJobs) {
			const actualDigest = sha256File(join(artifacts, archiveName));
			const sidecarDigest = badTarShaTarget === entry.target ? '0'.repeat(64) : actualDigest;
			writeFileSync(join(artifacts, `${archiveName}.sha256`), `${sidecarDigest}  ${archiveName}\n`);
			const sumDigest = badSums ? 'f'.repeat(64) : actualDigest;
			sumsLines.push(`${sumDigest}  ${archiveName}\n`);
		}
		writeFileSync(join(artifacts, 'SHA256SUMS'), sumsLines.join(''));

		const buildLayer = async (idx, entries) => {
			const layerTar = join(root, `layer-${idx}.tar`);
			const layerRes = await pythonPool.archive({ file: layerTar, mode: ociLayerMode, entries });
			assert.equal(layerRes.status, 0, layerRes.stderr);
			return readFileSync(layerTar);
		};

		const ociTargets = enabled.filter((entry) => entry.ociPlatform);
		const ociEntries = [];
		const addedBlobs = new Set();
		const pushBlob = (hex, bytes) => {
			if (addedBlobs.has(hex)) return;
			addedBlobs.add(hex);
			ociEntries.push({
				name: `blobs/sha256/${hex}`,
				b64: bytes.toString('base64'),
				mode: 0o644,
			});
		};
		const platformDescriptors = [];
		let layerIdx = 0;
		for (const entry of ociTargets) {
			const platformKey = `${entry.ociPlatform.os}/${entry.ociPlatform.architecture}`;
			if (ociOmitPlatform === platformKey) continue;
			const ociBin = ociBinaryBytesByPlatform[platformKey] ?? linuxBinaries[platformKey];
			const extraLayers = ociExtraLayersByPlatform[platformKey] ?? [];
			const layers = await Promise.all([
				buildLayer(layerIdx++, [
					{
						name: 'usr/local/bin/umbel-first-party',
						b64: ociBin.toString('base64'),
						mode: 0o755,
					},
				]),
				...extraLayers.map((entries) => buildLayer(layerIdx++, entries)),
			]);
			const overrides = ociConfigOverridesByPlatform[platformKey] ?? {};
			const defaultInnerConfig = {
				Entrypoint: ['/usr/local/bin/umbel-first-party'],
				User: '10001:10001',
				Env: [
					'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
					'UMBEL_WORKSPACE=/data',
				],
				Labels: {
					'io.modelcontextprotocol.server.name': 'io.github.lushly-dev/umbel',
				},
				ExposedPorts: { '7410/tcp': {} },
			};
			const configObj = {
				os: entry.ociPlatform.os,
				architecture: entry.ociPlatform.architecture,
				...overrides,
				config: {
					...defaultInnerConfig,
					...(overrides.config ?? {}),
				},
			};
			const configBytes = Buffer.from(JSON.stringify(configObj));
			const configHex = sha256Buf(configBytes);
			const layerRefs = layers.map((bytes) => {
				const hex = sha256Buf(bytes);
				const storedBytes = tamperBlobDigest ? Buffer.concat([bytes, Buffer.from('x')]) : bytes;
				pushBlob(hex, storedBytes);
				return { hex, size: bytes.length };
			});
			pushBlob(configHex, configBytes);
			const manifestBytes = Buffer.from(
				JSON.stringify({
					schemaVersion: 2,
					mediaType: 'application/vnd.oci.image.manifest.v1+json',
					config: {
						mediaType: 'application/vnd.oci.image.config.v1+json',
						digest: `sha256:${configHex}`,
						size: configBytes.length,
					},
					layers: layerRefs.map((l) => ({
						mediaType: 'application/vnd.oci.image.layer.v1.tar',
						digest: `sha256:${l.hex}`,
						size: l.size,
					})),
				})
			);
			const manifestHex = sha256Buf(manifestBytes);
			pushBlob(manifestHex, manifestBytes);
			platformDescriptors.push({
				mediaType: 'application/vnd.oci.image.manifest.v1+json',
				digest: `sha256:${manifestHex}`,
				size: manifestBytes.length,
				platform: {
					os: entry.ociPlatform.os,
					architecture: entry.ociPlatform.architecture,
				},
			});
		}

		ociEntries.push({
			name: 'oci-layout',
			text: JSON.stringify({ imageLayoutVersion: '1.0.0' }),
			mode: 0o644,
		});
		if (ociLayout === 'nested-index') {
			const nestedBytes = Buffer.from(
				JSON.stringify({
					schemaVersion: 2,
					mediaType: 'application/vnd.oci.image.index.v1+json',
					manifests: [
						...platformDescriptors,
						{
							mediaType: 'application/vnd.oci.image.manifest.v1+json',
							digest: `sha256:${'a'.repeat(64)}`,
							size: 10,
							platform: { os: 'unknown', architecture: 'unknown' },
						},
					],
				})
			);
			const nestedHex = sha256Buf(nestedBytes);
			pushBlob(nestedHex, nestedBytes);
			ociEntries.push({
				name: 'index.json',
				text: JSON.stringify({
					schemaVersion: 2,
					mediaType: 'application/vnd.oci.image.index.v1+json',
					manifests: [
						{
							mediaType: 'application/vnd.oci.image.index.v1+json',
							digest: `sha256:${nestedHex}`,
							size: nestedBytes.length,
							annotations: { 'org.opencontainers.image.ref.name': version },
						},
					],
				}),
				mode: 0o644,
			});
		} else {
			ociEntries.push({
				name: 'index.json',
				text: JSON.stringify({
					schemaVersion: 2,
					mediaType: 'application/vnd.oci.image.index.v1+json',
					manifests: platformDescriptors,
				}),
				mode: 0o644,
			});
		}
		const ociTar = `umbel-first-party-${version}-oci-index.tar`;
		await archive(ociTar, ociEntries, 'w');
		const ociDigest = badOciSha ? '0'.repeat(64) : sha256File(join(artifacts, ociTar));
		writeFileSync(join(artifacts, `${ociTar}.sha256`), `${ociDigest}  ${ociTar}\n`);
	}
	async function pythonArtifacts({
		wheelName = name,
		wheelVersion = version,
		sdistName = name,
		sdistVersion = version,
		wheelFile = `${stem}-py3-none-any.whl`,
		sdistFile = `${stem}.tar.gz`,
		sdistRoot = stem,
		wheelExtra = [],
		sdistExtra = [],
	} = {}) {
		await Promise.all([
			archive(wheelFile, [
				{
					name: `${stem}.dist-info/METADATA`,
					text: `Metadata-Version: 2.1\nName: ${wheelName}\nVersion: ${wheelVersion}\n`,
				},
				{ name: 'afd/__init__.py', text: '# fixture\n' },
				...wheelExtra,
			]),
			archive(sdistFile, [
				{
					name: `${sdistRoot}/PKG-INFO`,
					text: `Metadata-Version: 2.1\nName: ${sdistName}\nVersion: ${sdistVersion}\n`,
				},
				{ name: `${sdistRoot}/pyproject.toml`, text: manifestText },
				...sdistExtra,
			]),
		]);
	}
	async function rustArtifacts({
		crateName = name,
		crateVersion = version,
		sha = source,
		payload = 'pub fn example() {}\n',
		publish = publishList ? '["crates-io"]' : null,
		extra = [],
	} = {}) {
		const publishEntry = publish ? `publish = ${publish}\n` : '';
		await archive(`${name}-${version}.crate`, [
			{
				name: `${name}-${version}/Cargo.toml`,
				text: `[package]\nname='${crateName}'\nversion='${crateVersion}'\n${publishEntry}`,
			},
			{ name: `${name}-${version}/Cargo.toml.orig`, text: manifestText },
			{
				name: `${name}-${version}/.cargo_vcs_info.json`,
				text: JSON.stringify({ git: { sha1: sha }, path_in_vcs: manifestDir }),
			},
			{ name: `${name}-${version}/src/lib.rs`, text: payload },
			...extra,
		]);
	}
	return {
		root,
		artifacts,
		receipt,
		write,
		git,
		check,
		pythonArtifacts,
		rustArtifacts,
		umbelArtifacts,
		tag,
		version,
		source,
		stem,
	};
}

function rejected(result, pattern) {
	assert.equal(result.status, 1, result.stdout);
	assert.match(result.stderr, pattern);
}

describe('native release boundaries', { concurrency: TEST_CONCURRENCY }, () => {
	for (const format of Object.keys(tracks)) {
		const track = tracks[format];
		test(`${format}: admitted route binds exact source TOML version and tag`, async (t) => {
			const candidate = await fixture(t, format);
			const result = await candidate.check();
			assert.equal(result.status, 0, result.stderr);
			const receipt = JSON.parse(result.stdout);
			assert.equal(receipt.source, candidate.source);
			assert.equal(receipt.version, candidate.version);
			assert.equal(receipt.unit, track.unit);
			assert.equal(receipt.route, track.route);
			assert.equal(receipt.name, track.name);
		});
		for (const state of ['held', 'quarantined', 'unknown']) {
			test(`${format}: ${state} units reject before authentication`, async (t) => {
				const candidate = await fixture(t, format, (unit) => {
					unit.state = state;
				});
				rejected(await candidate.check(), /not admitted/);
			});
		}
		for (const [label, mutate, pattern] of [
			[
				'missing unit',
				(_, selected) => {
					selected.units = [];
				},
				/Unknown or duplicate/,
			],
			[
				'wrong authority',
				(unit) => {
					unit.authority = 'github: other/repo';
				},
				/authority mismatch/,
			],
			[
				'wrong protocol',
				(unit) => {
					unit.protocol = 'category-json-v1';
				},
				/protocol mismatch/,
			],
			[
				'unavailable route',
				(unit) => {
					unit.routes = [];
				},
				/route is not admitted/,
			],
			[
				'foreign identity',
				(unit) => {
					unit.distributions[0].name = 'upstream';
				},
				/identity mismatch/,
			],
			[
				'wrong manifest',
				(unit) => {
					unit.distributions[0].manifest = 'other.toml';
				},
				/identity mismatch/,
			],
			[
				'duplicate owner',
				(unit, selected) => {
					selected.units.push({ ...unit, id: 'other' });
				},
				/ambiguous/,
			],
		]) {
			test(`${format}: ${label} fails closed`, async (t) => {
				const candidate = await fixture(t, format, mutate);
				rejected(await candidate.check(), pattern);
			});
		}
		test(`${format}: an admitted unit cannot publish its exact held candidate`, async (t) => {
			const candidate = await fixture(t, format, (unit) => {
				unit.heldVersions = [track.version];
			});
			// Admission must fail even before inspecting this missing artifact directory.
			rejected(
				await candidate.check(['--artifacts', join(candidate.root, 'missing')]),
				/candidate is held/
			);
		});
		test(`${format}: a hold on another exact version preserves release eligibility`, async (t) => {
			const candidate = await fixture(t, format, (unit) => {
				unit.heldVersions = [track.previous];
			});
			const result = await candidate.check();
			assert.equal(result.status, 0, result.stderr);
		});
		test(`${format}: versions below initialVersion reject before artifact inspection`, async (t) => {
			const candidate = await fixture(t, format, (unit) => {
				unit.distributions[0].initialVersion = track.next;
			});
			rejected(
				await candidate.check(['--artifacts', join(candidate.root, 'missing')]),
				/Version progression reset/
			);
		});
		test(`${format}: versions above initialVersion remain admitted`, async (t) => {
			const candidate = await fixture(t, format, (unit) => {
				unit.distributions[0].initialVersion = track.previous;
			});
			const result = await candidate.check();
			assert.equal(result.status, 0, result.stderr);
		});
		test(`${format}: build metadata does not change baseline precedence`, async (t) => {
			const candidate = await fixture(t, format, (unit) => {
				unit.distributions[0].initialVersion = `${track.version}+trace.1`;
			});
			const result = await candidate.check();
			assert.equal(result.status, 0, result.stderr);
		});
		test(`${format}: stable versions follow prerelease baselines`, async (t) => {
			const stable = track.version.split('-')[0];
			const candidate = await fixture(
				t,
				format,
				(unit) => {
					unit.distributions[0].initialVersion = `${stable}-rc.1`;
					if (unit.maturity === 'preview') unit.maturity = 'beta';
				},
				stable
			);
			const result = await candidate.check();
			assert.equal(result.status, 0, result.stderr);
		});
		test(`${format}: malformed baselines fail closed`, async (t) => {
			const candidate = await fixture(t, format, (unit) => {
				unit.distributions[0].initialVersion = '0.2.1-01';
			});
			rejected(await candidate.check(), /Unsupported release SemVer/);
		});
		test(`${format}: declared held internal prerequisites require registry evidence support`, async (t) => {
			const candidate = await fixture(t, format, (unit, selected) => {
				unit.prerequisites = [{ registry: 'pypi', name: 'held-foundation', range: '^1.0.0' }];
				selected.units.push({
					...unit,
					id: 'held-foundation',
					state: 'held',
					routes: [],
					distributions: [
						{
							name: 'held-foundation',
							registry: 'pypi',
							format: 'python',
							manifest: 'foundations/held/pyproject.toml',
						},
					],
				});
			});
			rejected(
				await candidate.check(['--artifacts', join(candidate.root, 'missing')]),
				/prerequisites require a configured read-only registry evidence adapter/
			);
		});
		test(`${format}: declared registry prerequisites require registry evidence support`, async (t) => {
			const candidate = await fixture(t, format, (unit) => {
				unit.prerequisites = [{ registry: 'npm', name: '@external/foundation', range: '^1.0.0' }];
			});
			rejected(
				await candidate.check(['--artifacts', join(candidate.root, 'missing')]),
				/prerequisites require a configured read-only registry evidence adapter/
			);
		});
		test(`${format}: another source commit cannot substitute for tag`, async (t) => {
			const candidate = await fixture(t, format);
			candidate.write('other.txt', 'changed source');
			await candidate.git('add', 'other.txt');
			await candidate.git(
				'-c',
				'user.name=Fixture',
				'-c',
				'user.email=fixture@example.test',
				'commit',
				'-qm',
				'other'
			);
			rejected(await candidate.check(), /not the exact release tag source/);
		});
		test(`${format}: changed inventory cannot silently reopen publication`, async (t) => {
			const candidate = await fixture(t, format);
			candidate.write('scripts/release/inventory.json', '{}');
			rejected(await candidate.check(), /Inventory differs/);
		});
		test(`${format}: manifest version really comes from TOML and must match tag`, async (t) => {
			const candidate = await fixture(t, format);
			await candidate.git('tag', '-d', candidate.tag);
			await candidate.git('tag', `${track.prefix}9.9.9`);
			rejected(
				await candidate.check(['--tag', `${track.prefix}9.9.9`]),
				/version does not match tag/
			);
		});
	}

	for (const [version, baseline, admitted] of [
		['1.0.0-rc.2', '1.0.0', false],
		['1.0.0-rc.2', '1.0.0-rc.10', false],
		['1.0.0-rc.10', '1.0.0-rc.2', true],
		['1.0.0-1', '1.0.0-alpha', false],
		['1.0.0-alpha', '1.0.0-1', true],
		['1.0.0-alpha', '1.0.0-alpha.1', false],
		['1.0.0-alpha.1', '1.0.0-alpha', true],
		['1.0.0-rc.1+build.2', '1.0.0-rc.1+build.1', true],
	]) {
		test(`Rust: SemVer ${version} against baseline ${baseline}`, async (t) => {
			const candidate = await fixture(
				t,
				'rust',
				(unit) => {
					unit.distributions[0].initialVersion = baseline;
				},
				version
			);
			const result = await candidate.check();
			if (admitted) assert.equal(result.status, 0, result.stderr);
			else rejected(result, /Version progression reset/);
		});
	}

	for (const track of ['python', 'botcore']) {
		const label = track === 'python' ? 'Python' : 'Botcore';
		test(`${label}: exact wheel and sdist produce a hash receipt and unchanged readback`, async (t) => {
			const candidate = await fixture(t, track);
			await candidate.pythonArtifacts();
			const result = await candidate.check([
				'--artifacts',
				candidate.artifacts,
				'--receipt',
				candidate.receipt,
			]);
			assert.equal(result.status, 0, result.stderr);
			const receipt = JSON.parse(result.stdout);
			assert.equal(receipt.name, tracks[track].name);
			assert.deepEqual(
				receipt.artifacts.map((artifact) => artifact.file),
				[`${candidate.stem}-py3-none-any.whl`, `${candidate.stem}.tar.gz`]
			);
			assert.ok(receipt.artifacts.every((artifact) => /^[a-f0-9]{64}$/.test(artifact.sha256)));
			assert.equal(
				(
					await candidate.check([
						'--artifacts',
						candidate.artifacts,
						'--verify-receipt',
						candidate.receipt,
					])
				).status,
				0
			);
			await candidate.pythonArtifacts({
				wheelExtra: [{ name: 'afd/changed.py', text: '# changed payload\n' }],
			});
			rejected(
				await candidate.check([
					'--artifacts',
					candidate.artifacts,
					'--verify-receipt',
					candidate.receipt,
				]),
				/receipt no longer matches/
			);
		});

		for (const [name, options, pattern] of [
			['wrong wheel identity', () => ({ wheelName: 'foreign' }), /metadata name mismatch/],
			['wrong wheel version', () => ({ wheelVersion: '9.9.9' }), /metadata version mismatch/],
			['wrong sdist version', () => ({ sdistVersion: '9.9.9' }), /metadata version mismatch/],
			[
				'unsafe sdist member',
				() => ({ sdistExtra: [{ name: '../outside', text: 'bad' }] }),
				/Unsafe archive member/,
			],
			[
				'duplicate wheel metadata',
				(candidate) => ({
					wheelExtra: [
						{
							name: `${candidate.stem}.dist-info/METADATA`,
							text: `Name: ${tracks[track].name}\nVersion: ${candidate.version}\n`,
						},
					],
				}),
				/Duplicate archive member/,
			],
		]) {
			test(`${label}: ${name} rejects the entire artifact set`, async (t) => {
				const candidate = await fixture(t, track);
				await candidate.pythonArtifacts(options(candidate));
				rejected(await candidate.check(['--artifacts', candidate.artifacts]), pattern);
			});
		}

		test(`${label}: unexpected files and missing sdists are never silently skipped`, async (t) => {
			const candidate = await fixture(t, track);
			await candidate.pythonArtifacts();
			writeFileSync(join(candidate.artifacts, 'foreign.whl'), 'foreign');
			rejected(
				await candidate.check(['--artifacts', candidate.artifacts]),
				/exactly one wheel and one sdist/
			);
			rmSync(join(candidate.artifacts, 'foreign.whl'));
			rmSync(join(candidate.artifacts, `${candidate.stem}.tar.gz`));
			rejected(
				await candidate.check(['--artifacts', candidate.artifacts]),
				/exactly one wheel and one sdist/
			);
		});
	}

	for (const format of Object.keys(tracks)) {
		/** A commit outside the candidate's history, with `parents` as its parents. */
		function commitTree(candidate, ...parents) {
			return candidate.git(
				'-c',
				'user.name=Fixture',
				'-c',
				'user.email=fixture@example.test',
				'commit-tree',
				'HEAD^{tree}',
				...parents.flatMap((parent) => ['-p', parent]),
				'-m',
				'other'
			);
		}
		test(`${format}: a tag whose commit main does not contain is refused`, async (t) => {
			const candidate = await fixture(t, format);
			await candidate.git('update-ref', 'refs/remotes/origin/main', await commitTree(candidate));
			rejected(await candidate.check(), /not on main/);
		});
		test(`${format}: a tag behind main's tip is admitted`, async (t) => {
			const candidate = await fixture(t, format);
			await candidate.git(
				'update-ref',
				'refs/remotes/origin/main',
				await commitTree(candidate, 'HEAD')
			);
			const result = await candidate.check();
			assert.equal(result.status, 0, result.stderr);
		});
		test(`${format}: a shallow checkout fails closed`, async (t) => {
			const candidate = await fixture(t, format);
			writeFileSync(join(candidate.root, '.git/shallow'), `${candidate.source}\n`);
			rejected(await candidate.check(), /shallow/);
		});
		test(`${format}: a checkout without main fails closed`, async (t) => {
			const candidate = await fixture(t, format);
			await candidate.git('update-ref', '-d', 'refs/remotes/origin/main');
			rejected(await candidate.check(), /origin\/main is missing/);
		});
	}

	test('Botcore: the inventory admits lushly-botcore alone, on the AFD publisher', () => {
		const family = inventory.units.filter((unit) => unit.family === 'botcore');
		const botcore = family.find((unit) => unit.id === 'botcore');
		assert.equal(botcore.state, 'admitted');
		assert.equal(botcore.authority, 'github: lushly-dev/afd');
		assert.deepEqual(botcore.routes, ['pypi-botcore']);
		assert.deepEqual(
			botcore.distributions.map(({ name, registry, manifest, format }) => ({
				name,
				registry,
				manifest,
				format,
			})),
			[
				{
					name: tracks.botcore.name,
					registry: 'pypi',
					manifest: tracks.botcore.manifest,
					format: 'python',
				},
			]
		);
		const others = family.filter((unit) => unit !== botcore);
		// The five imported distributions keep their upstream authority; a plugin authored in AFD
		// since (botcore-factory) claims none. Every one of them is quarantined.
		const imported = others.filter((unit) => unit.authority === 'github: lushly-dev/botcore');
		assert.equal(imported.length, 5);
		for (const unit of others) {
			assert.equal(unit.state, 'quarantined', unit.id);
			if (!imported.includes(unit)) assert.match(unit.authority, /^none: /, unit.id);
		}
	});

	test('Botcore: the guard has no track for the quarantined distributions', async (t) => {
		const candidate = await fixture(t, 'botcore');
		const quarantined = inventory.units.filter(
			(item) => item.family === 'botcore' && item.id !== 'botcore'
		);
		const results = await Promise.all(
			quarantined.map((unit) =>
				pythonPool.guard([
					'--root',
					candidate.root,
					'--unit',
					unit.id,
					'--route',
					unit.routes[0] ?? 'pypi-botcore',
					'--tag',
					candidate.tag,
				])
			)
		);
		for (const result of results) {
			rejected(result, /Unknown native release unit/);
		}
	});

	test('Botcore: restoring the old authority closes the AFD route', async (t) => {
		const candidate = await fixture(t, 'botcore', (unit) => {
			unit.state = 'quarantined';
			unit.authority = 'github: lushly-dev/botcore';
		});
		rejected(await candidate.check(), /not admitted/);
	});

	for (const [name, options, pattern] of [
		[
			'an unnormalized sdist file name',
			{ sdistFile: 'lushly-botcore-0.6.0.tar.gz' },
			/Sdist filename identity/,
		],
		[
			'an unnormalized wheel file name',
			{ wheelFile: 'lushly-botcore-0.6.0-py3-none-any.whl' },
			/Wheel filename identity/,
		],
		['an unnormalized sdist root', { sdistRoot: 'lushly-botcore-0.6.0' }, /expected PKG-INFO/],
		['normalized wheel metadata', { wheelName: 'lushly_botcore' }, /metadata name mismatch/],
		['normalized sdist metadata', { sdistName: 'lushly_botcore' }, /metadata name mismatch/],
	]) {
		test(`Botcore: ${name} rejects the artifact set`, async (t) => {
			const candidate = await fixture(t, 'botcore');
			await candidate.pythonArtifacts(options);
			rejected(await candidate.check(['--artifacts', candidate.artifacts]), pattern);
		});
	}

	for (const manifestName of ['botcore', 'lushly_botcore', 'afd']) {
		test(`Botcore: source manifest name ${manifestName} is rejected`, async (t) => {
			const candidate = await fixture(t, 'botcore', () => {}, undefined, manifestName);
			rejected(await candidate.check(), /Source manifest name mismatch/);
		});
	}

	for (const track of ['rust', 'umbelStore', 'umbelSdk']) {
		const info = tracks[track];
		const manifestDir = info.manifest.slice(0, info.manifest.lastIndexOf('/'));
		test(`Rust (${info.unit}): actual packaged manifest, source payload and candidate revision produce a receipt`, async (t) => {
			const candidate = await fixture(t, track);
			await candidate.rustArtifacts();
			const result = await candidate.check([
				'--artifacts',
				candidate.artifacts,
				'--receipt',
				candidate.receipt,
			]);
			assert.equal(result.status, 0, result.stderr);
			const receipt = JSON.parse(result.stdout);
			assert.equal(receipt.unit, info.unit);
			assert.equal(receipt.name, info.name);
			assert.equal(receipt.artifacts.length, 1);
			assert.equal(receipt.artifacts[0].file, `${info.name}-${info.version}.crate`);
			assert.equal(
				(
					await candidate.check([
						'--artifacts',
						candidate.artifacts,
						'--verify-receipt',
						candidate.receipt,
					])
				).status,
				0
			);
			await candidate.rustArtifacts({
				extra: [
					{ name: `${info.name}-${info.version}/Cargo.lock`, text: '# generated lock changed\n' },
				],
			});
			rejected(
				await candidate.check([
					'--artifacts',
					candidate.artifacts,
					'--verify-receipt',
					candidate.receipt,
				]),
				/receipt no longer matches/
			);
		});

		for (const [label, options, pattern] of [
			['wrong crate identity', { crateName: 'foreign' }, /identity\/version mismatch/],
			['wrong crate version', { crateVersion: '9.9.9' }, /identity\/version mismatch/],
			[
				'disallowed registry publish list',
				{ publish: '["other-registry"]' },
				/does not admit crates\.io/,
			],
			['wrong candidate revision', { sha: '0'.repeat(40) }, /source revision/],
			['changed source payload', { payload: '// injected\n' }, /payload differs/],
			['unsafe member', { extra: [{ name: '/outside', text: 'bad' }] }, /Unsafe archive member/],
		]) {
			test(`Rust (${info.unit}): ${label} rejects before token acquisition`, async (t) => {
				const candidate = await fixture(t, track);
				await candidate.rustArtifacts(options);
				rejected(await candidate.check(['--artifacts', candidate.artifacts]), pattern);
			});
		}

		test(`Rust (${info.unit}): source edits after packaging invalidate the pre-upload check`, async (t) => {
			const candidate = await fixture(t, track);
			await candidate.rustArtifacts();
			candidate.write(`${manifestDir}/src/lib.rs`, '// changed after archive inspection\n');
			rejected(await candidate.check(['--artifacts', candidate.artifacts]), /uncommitted changes/);
		});

		test(`Rust (${info.unit}): publish = false in Cargo.toml rejects on crates-tag`, async (t) => {
			const candidate = await fixture(t, track);
			candidate.write(
				info.manifest,
				`[package]\nname = '${info.name}'\nversion = '${info.version}'\npublish = false\n`
			);
			await candidate.git('add', info.manifest);
			await candidate.git(
				'-c',
				'user.name=Fixture',
				'-c',
				'user.email=fixture@example.test',
				'commit',
				'-qm',
				'set publish=false'
			);
			await candidate.git('tag', '-f', candidate.tag);
			await candidate.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
			rejected(await candidate.check(), /does not admit crates\.io/);
		});
	}

	test('Umbel crates: inventory admits umbel-store (0.1.0) and umbel-sdk (0.2.0) on crates-tag and guard rejects quarantined crates', async (t) => {
		const store = inventory.units.find((unit) => unit.id === 'umbel-store');
		const sdk = inventory.units.find((unit) => unit.id === 'umbel-sdk');
		assert.equal(store.state, 'admitted');
		assert.equal(store.authority, 'github: lushly-dev/afd');
		assert.deepEqual(store.routes, ['crates-tag']);
		assert.equal(store.distributions[0].initialVersion, '0.1.0');
		assert.equal(store.distributions[0].private, undefined);
		assert.equal(sdk.state, 'admitted');
		assert.equal(sdk.authority, 'github: lushly-dev/afd');
		assert.deepEqual(sdk.routes, ['crates-tag']);
		assert.equal(sdk.distributions[0].initialVersion, '0.2.0');
		assert.equal(sdk.distributions[0].private, undefined);
		const candidate = await fixture(t, 'umbelStore');
		const admitted = new Set(['umbel-first-party', 'umbel-store', 'umbel-sdk']);
		const quarantined = inventory.units.filter(
			(item) => item.family === 'umbel' && !admitted.has(item.id)
		);
		const results = await Promise.all(
			quarantined.map((unit) =>
				pythonPool.guard([
					'--root',
					candidate.root,
					'--unit',
					unit.id,
					'--route',
					'crates-tag',
					'--tag',
					candidate.tag,
				])
			)
		);
		for (const result of results) {
			rejected(result, /Unknown native release unit/);
		}
	});
});

test('Native publisher workflow contracts preserve events, pins, gates and guard ordering', () => {
	const python = readFileSync('.github/workflows/publish-python.yml', 'utf8');
	const botcore = readFileSync('.github/workflows/publish-botcore.yml', 'utf8');
	const rust = readFileSync('.github/workflows/publish-rust.yml', 'utf8');
	for (const workflow of [python, botcore, rust]) {
		for (const line of workflow
			.split('\n')
			.filter((line) => line.includes('uses:') && !line.includes('uses: ./'))) {
			assert.match(line, /@[a-f0-9]{40} # v\d/);
		}
		assert.doesNotMatch(workflow, /ref: (main|master)\b/);
		assert.match(workflow, /python-version: '3\.12'/);
	}
	assert.match(python, /release:\n\s+types: \[published\]/);
	assert.match(
		python,
		/if: github.event_name == 'push' \|\| startsWith\(github.event.release.tag_name, 'python-v'\)/
	);
	assert.match(python, /needs: \[version, test\]/);
	assert.match(python, /uses: \.\/\.github\/workflows\/python.yml/);
	assert.match(
		python,
		/--verify-receipt "\$RUNNER_TEMP\/native-python-receipt\/native-python-receipt.json"/
	);
	assert.ok(
		python.lastIndexOf('--unit afd-python --route pypi-tag') <
			python.indexOf('uses: pypa/gh-action-pypi-publish')
	);
	assert.match(python, /skip-existing: true/);
	// The Botcore publisher mirrors the Python one on its own tag, route, gate and environment.
	assert.match(botcore, /release:\n\s+types: \[published\]/);
	assert.match(botcore, /push:\n\s+tags:\n\s+- 'botcore-v\*'/);
	assert.match(
		botcore,
		/if: github.event_name == 'push' \|\| startsWith\(github.event.release.tag_name, 'botcore-v'\)/
	);
	assert.match(botcore, /^permissions:\n {2}contents: read\n/m);
	assert.equal(botcore.match(/id-token: write/g)?.length, 1);
	assert.ok(botcore.indexOf('id-token: write') > botcore.indexOf('\n  publish:'));
	assert.match(botcore, /needs: \[version, test\]/);
	assert.match(botcore, /uses: \.\/\.github\/workflows\/botcore.yml/);
	assert.match(readFileSync('.github/workflows/botcore.yml', 'utf8'), /^ {2}workflow_call:/m);
	assert.match(
		botcore,
		/environment:\n\s+name: pypi-botcore\n\s+url: https:\/\/pypi.org\/project\/lushly-botcore\//
	);
	assert.ok(
		botcore.indexOf('--receipt "$RUNNER_TEMP/native-botcore-receipt.json"') <
			botcore.indexOf('--verify-receipt')
	);
	assert.match(
		botcore,
		/--verify-receipt "\$RUNNER_TEMP\/native-botcore-receipt\/native-botcore-receipt.json"/
	);
	assert.equal(
		botcore.match(/--unit botcore --route pypi-botcore --tag "\$RELEASE_TAG"/g)?.length,
		4
	);
	assert.doesNotMatch(botcore, /--unit afd-|--route pypi-tag|secrets\./);
	assert.ok(
		botcore.lastIndexOf('--unit botcore --route pypi-botcore') <
			botcore.indexOf('uses: pypa/gh-action-pypi-publish')
	);
	assert.match(botcore, /skip-existing: true/);
	// The same action pins as the Python publisher.
	const pins = (workflow) => new Set(workflow.match(/uses: [\w./-]+@[a-f0-9]{40} # v[\d.]+/g));
	assert.deepEqual(pins(botcore), pins(python));
	assert.match(rust, /tags:\n\s+- 'rust-v\*'\n\s+- 'umbel-store-v\*'\n\s+- 'umbel-sdk-v\*'/);
	assert.match(rust, /needs: \[version, check, check-umbel, package\]/);
	assert.match(rust, /uses: \.\/\.github\/workflows\/rust\.yml/);
	assert.match(rust, /uses: \.\/\.github\/workflows\/umbel\.yml/);
	const receiptWritePos = rust.indexOf('--receipt "$RUNNER_TEMP/native-rust-receipt.json"');
	const authActionPos = rust.indexOf('uses: rust-lang/crates-io-auth-action');
	const verifyReceiptPos = rust.lastIndexOf(
		'--verify-receipt "$RUNNER_TEMP/native-rust-receipt/native-rust-receipt.json"'
	);
	const publishCmdPos = rust.lastIndexOf(
		'cargo publish --no-verify -p "$CRATE" --registry crates-io'
	);
	assert.ok(receiptWritePos >= 0 && authActionPos > receiptWritePos);
	assert.ok(verifyReceiptPos >= 0 && publishCmdPos > verifyReceiptPos);
	assert.match(rust, /if: steps\.registry\.outputs\.published == 'false'/);
	// Every checkout takes the exact tag ref, never a same-named branch, with main's history for
	// the guard. Each step runs from its `uses:` line to the next step.
	for (const workflow of [python, botcore, rust]) {
		const steps = workflow.split('uses: actions/checkout@').slice(1);
		assert.ok(steps.length >= 2);
		for (const step of steps) {
			const block = step.split(/\n {6}- /)[0];
			assert.match(block, /^ {10}ref: \$\{\{ github\.ref \}\}$/m);
			assert.match(block, /^ {10}fetch-depth: 0$/m);
		}
	}
});

test('Publish Rust workflow isolates cargo package from OIDC and routes each tag to its gate', () => {
	const rust = readFileSync('.github/workflows/publish-rust.yml', 'utf8');
	const rustJobBlock = (jobId) => {
		const start = rust.indexOf(`\n  ${jobId}:\n`);
		assert.ok(start >= 0, `publish-rust.yml is missing job ${jobId}`);
		const rest = rust.slice(start + 1);
		const next = rest.search(/\n {2}[a-z][\w-]*:\n/);
		return next < 0 ? rest : rest.slice(0, next);
	};
	const versionJob = rustJobBlock('version');
	const checkJob = rustJobBlock('check');
	const checkUmbelJob = rustJobBlock('check-umbel');
	const packageJob = rustJobBlock('package');
	const publishJob = rustJobBlock('publish');

	// Verify exact tag-to-(unit, crate, version prefix, gate/workdir) routing in every job.
	assert.match(
		versionJob,
		/rust-v\*\) UNIT="afd-rust"; CRATE="afd"; VERSION="\$\{RELEASE_TAG#rust-v\}"; GATE="rust" ;;/
	);
	assert.match(
		versionJob,
		/umbel-store-v\*\) UNIT="umbel-store"; CRATE="umbel-store"; VERSION="\$\{RELEASE_TAG#umbel-store-v\}"; GATE="umbel" ;;/
	);
	assert.match(
		versionJob,
		/umbel-sdk-v\*\) UNIT="umbel-sdk"; CRATE="umbel-sdk"; VERSION="\$\{RELEASE_TAG#umbel-sdk-v\}"; GATE="umbel" ;;/
	);
	assert.match(
		versionJob,
		/\*\) echo "::error::Unsupported Rust release tag: \$RELEASE_TAG"; exit 1 ;;/
	);
	for (const [label, block] of [
		['package', packageJob],
		['publish', publishJob],
	]) {
		assert.match(
			block,
			/rust-v\*\) UNIT="afd-rust"; CRATE="afd"; VERSION="\$\{RELEASE_TAG#rust-v\}"; WORKDIR="packages\/rust" ;;/,
			label
		);
		assert.match(
			block,
			/umbel-store-v\*\) UNIT="umbel-store"; CRATE="umbel-store"; VERSION="\$\{RELEASE_TAG#umbel-store-v\}"; WORKDIR="endpoints\/umbel" ;;/,
			label
		);
		assert.match(
			block,
			/umbel-sdk-v\*\) UNIT="umbel-sdk"; CRATE="umbel-sdk"; VERSION="\$\{RELEASE_TAG#umbel-sdk-v\}"; WORKDIR="endpoints\/umbel" ;;/,
			label
		);
		assert.match(
			block,
			/\*\) echo "::error::Unsupported Rust release tag: \$RELEASE_TAG"; exit 1 ;;/,
			label
		);
	}

	assert.match(checkJob, /if: needs\.version\.outputs\.gate == 'rust'/);
	assert.match(checkJob, /uses: \.\/\.github\/workflows\/rust\.yml/);
	assert.match(checkUmbelJob, /if: needs\.version\.outputs\.gate == 'umbel'/);
	assert.match(checkUmbelJob, /issues: read/);
	assert.match(checkUmbelJob, /uses: \.\/\.github\/workflows\/umbel\.yml/);

	// Packaging compiles and verifies dependencies in a read-only job with no OIDC or environment.
	assert.match(packageJob, /needs: \[version, check, check-umbel\]/);
	assert.match(
		packageJob,
		/needs\.version\.result == 'success' &&\s+\(\(needs\.version\.outputs\.gate == 'rust' && needs\.check\.result == 'success'\) \|\|\s+\(needs\.version\.outputs\.gate == 'umbel' && needs\.check-umbel\.result == 'success'\)\)/
	);
	assert.doesNotMatch(packageJob, /id-token|environment:|crates-io-auth-action|cargo publish/);
	const cargoPackageIdx = packageJob.indexOf('cargo package -p "$CRATE" --registry crates-io');
	const receiptWriteIdx = packageJob.indexOf('--receipt "$RUNNER_TEMP/native-rust-receipt.json"');
	assert.ok(cargoPackageIdx >= 0, 'package job must run cargo package');
	assert.ok(
		receiptWriteIdx > cargoPackageIdx,
		'package job must write receipt after cargo package'
	);

	// Publishing runs in `crates-io` with the sole `id-token: write`, verifies the downloaded receipt
	// before OIDC authentication and again before `cargo publish --no-verify`, and never compiles.
	assert.match(publishJob, /needs: \[version, check, check-umbel, package\]/);
	assert.match(publishJob, /needs\.package\.result == 'success'/);
	assert.match(publishJob, /needs\.package\.outputs\.published == 'false'/);
	assert.match(
		publishJob,
		/needs\.version\.result == 'success' &&[\s\S]*\(\(needs\.version\.outputs\.gate == 'rust' && needs\.check\.result == 'success'\) \|\|\s+\(needs\.version\.outputs\.gate == 'umbel' && needs\.check-umbel\.result == 'success'\)\)/
	);
	assert.match(
		publishJob,
		/environment:\n\s+name: crates-io\n\s+url: https:\/\/crates\.io\/crates\/\$\{\{ needs\.version\.outputs\.crate \}\}/
	);
	assert.equal(rust.match(/id-token: write/g)?.length, 1);
	assert.ok(rust.indexOf('id-token: write') > rust.indexOf('\n  publish:'));
	assert.doesNotMatch(publishJob, /cargo package/);
	const verifyBeforeAuthIdx = publishJob.indexOf(
		'--verify-receipt "$RUNNER_TEMP/native-rust-receipt/native-rust-receipt.json"'
	);
	const authIdx = publishJob.indexOf('uses: rust-lang/crates-io-auth-action');
	const verifyBeforePublishIdx = publishJob.lastIndexOf(
		'--verify-receipt "$RUNNER_TEMP/native-rust-receipt/native-rust-receipt.json"'
	);
	const cargoPublishIdx = publishJob.indexOf(
		'cargo publish --no-verify -p "$CRATE" --registry crates-io'
	);
	assert.ok(verifyBeforeAuthIdx >= 0, 'publish job must verify receipt before auth');
	assert.ok(authIdx > verifyBeforeAuthIdx, 'auth must follow receipt verification');
	assert.ok(
		verifyBeforePublishIdx > authIdx,
		'publish job must re-verify receipt before cargo publish'
	);
	assert.ok(
		cargoPublishIdx > verifyBeforePublishIdx,
		'cargo publish --no-verify must follow receipt re-verification'
	);
	assert.match(publishJob, /if: steps\.registry\.outputs\.published == 'false'/);
});

describe('umbel release boundaries and packaging', { concurrency: TEST_CONCURRENCY }, () => {
	test('Umbel: valid multi-platform archives, SHA256SUMS and two-platform OCI index bind into a verifiable receipt', async (t) => {
		const candidate = await fixture(t, 'umbel');
		await candidate.umbelArtifacts();
		const created = await candidate.check([
			'--artifacts',
			candidate.artifacts,
			'--receipt',
			candidate.receipt,
		]);
		assert.equal(created.status, 0, created.stderr);
		const receipt = JSON.parse(readFileSync(candidate.receipt, 'utf8'));
		assert.equal(receipt.unit, 'umbel-first-party');
		assert.equal(receipt.route, 'github-release-oci');
		// 4 enabled targets (2 files each) + SHA256SUMS + oci-index.tar + oci-index.tar.sha256 = 11
		assert.equal(receipt.artifacts.length, 11);
		assert.deepEqual(Object.keys(receipt.ociConfigDigests).sort(), ['linux/amd64', 'linux/arm64']);
		assert.match(receipt.targetsSha256, /^[0-9a-f]{64}$/);
		const verified = await candidate.check([
			'--artifacts',
			candidate.artifacts,
			'--verify-receipt',
			candidate.receipt,
		]);
		assert.equal(verified.status, 0, verified.stderr);
		// Tampering with the receipt rejects before publish.
		writeFileSync(candidate.receipt, JSON.stringify({ ...receipt, version: '9.9.9-preview.0' }));
		rejected(
			await candidate.check([
				'--artifacts',
				candidate.artifacts,
				'--verify-receipt',
				candidate.receipt,
			]),
			/receipt no longer matches/
		);

		// A release without Windows still verifies its three archives and nine artifacts.
		const unixCandidate = await fixture(t, 'umbel', (_unit, _selected, targets) => {
			const win = targets.targets.find((entry) => entry.target === 'x86_64-pc-windows-msvc');
			win.enabled = false;
		});
		await unixCandidate.umbelArtifacts();
		const unixRes = await unixCandidate.check(['--artifacts', unixCandidate.artifacts]);
		assert.equal(unixRes.status, 0, unixRes.stderr);
		assert.equal(JSON.parse(unixRes.stdout).artifacts.length, 9);
	});

	test('Umbel: dropping publish = false rejects before build or publish', async (t) => {
		const candidate = await fixture(t, 'umbel');
		candidate.write(
			'endpoints/umbel/first-party/Cargo.toml',
			"[package]\nname = 'umbel-first-party'\nversion = '0.1.0-preview.0'\n"
		);
		await candidate.git('add', 'endpoints/umbel/first-party/Cargo.toml');
		await candidate.git(
			'-c',
			'user.name=Fixture',
			'-c',
			'user.email=fixture@example.test',
			'commit',
			'-qm',
			'drop publish=false'
		);
		await candidate.git('tag', '-f', candidate.tag);
		await candidate.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
		rejected(await candidate.check(), /publish = false/);
	});

	for (const [label, options, pattern, enableWindows = false] of [
		[
			'non-ELF Linux binary',
			{ binaryBytesByTarget: { 'x86_64-unknown-linux-gnu': Buffer.from('#!/bin/sh\necho hi\n') } },
			/ELF executable/,
		],
		[
			'wrong-arch aarch64 ELF in x86_64 archive',
			{ binaryBytesByTarget: { 'x86_64-unknown-linux-gnu': fakeElf(183) } },
			/x86_64 ELF/,
		],
		[
			'wrong-arch x86_64 ELF in aarch64 archive',
			{ binaryBytesByTarget: { 'aarch64-unknown-linux-gnu': fakeElf(62) } },
			/aarch64 ELF/,
		],
		[
			'wrong binary format in umbel-hook',
			{ hookBytesByTarget: { 'aarch64-unknown-linux-gnu': fakeElf(62) } },
			/aarch64 ELF/,
		],
		[
			'single-slice Mach-O missing x86_64 slice in universal macOS archive',
			{ binaryBytesByTarget: { 'universal-apple-darwin': fakeMachOUniversal([0x0100000c]) } },
			/at least 2 architecture slices/,
		],
		[
			'Mach-O universal with wrong cputype slice',
			{
				binaryBytesByTarget: {
					'universal-apple-darwin': fakeMachOUniversal([0x0100000c, 0x00000007]),
				},
			},
			/exact arm64 and x86_64 slices/,
		],
		[
			'32-bit PE32 instead of PE32+ in Windows zip archive',
			{ binaryBytesByTarget: { 'x86_64-pc-windows-msvc': fakePe32Plus(0x8664, 0x010b) } },
			/PE32\+ optional header magic/,
			true,
		],
		[
			'wrong machine in Windows PE32+ executable',
			{ binaryBytesByTarget: { 'x86_64-pc-windows-msvc': fakePe32Plus(0xaa64, 0x020b) } },
			/PE32\+ x86_64 machine/,
			true,
		],
		[
			'symlink in Windows zip archive',
			{
				tarExtraByTarget: {
					'x86_64-pc-windows-msvc': [
						{
							name: 'umbel-0.1.0-preview.0-x86_64-pc-windows-msvc/link',
							linkname: '/etc/passwd',
						},
					],
				},
			},
			/link or special file/,
			true,
		],
		[
			'missing umbel-hook binary in archive',
			{ omitHookTarget: 'x86_64-unknown-linux-gnu' },
			/exact expected members/i,
		],
		['non-executable binary mode', { binaryMode: 0o644 }, /executable/],
		['tampered LICENSE', { licenseText: 'Apache-2.0\n' }, /LICENSE differs/],
		['empty README', { readmeText: '   \n' }, /README\.md/],
		[
			'stray file in tarball',
			{
				tarExtraByTarget: {
					'x86_64-unknown-linux-gnu': [
						{ name: 'umbel-0.1.0-preview.0-x86_64-unknown-linux-gnu/extra', text: 'x' },
					],
				},
			},
			/unexpected member|exact expected members/i,
		],
		[
			'symlink in tarball',
			{
				tarExtraByTarget: {
					'x86_64-unknown-linux-gnu': [
						{
							name: 'umbel-0.1.0-preview.0-x86_64-unknown-linux-gnu/link',
							linkname: '/etc/passwd',
						},
					],
				},
			},
			/link or special file/,
		],
		[
			'tampered tarball .sha256',
			{ badTarShaTarget: 'x86_64-unknown-linux-gnu' },
			/sha256 mismatch/i,
		],
		['tampered SHA256SUMS', { badSums: true }, /SHA256SUMS mismatch/i],
		['tampered OCI .sha256', { badOciSha: true }, /OCI.*sha256 mismatch/i],
		[
			'OCI index missing linux/arm64 platform',
			{ ociOmitPlatform: 'linux/arm64' },
			/OCI index platforms .* do not match expected/i,
		],
		[
			'binary bytes differ between x86_64 tarball and OCI linux/amd64 image',
			{
				ociBinaryBytesByPlatform: {
					'linux/amd64': Buffer.concat([fakeElf(62), Buffer.from('diff')]),
				},
			},
			/binary differs/i,
		],
		[
			'binary bytes differ between aarch64 tarball and OCI linux/arm64 image',
			{
				ociBinaryBytesByPlatform: {
					'linux/arm64': Buffer.concat([fakeElf(183), Buffer.from('diff')]),
				},
			},
			/binary differs/i,
		],
		[
			'OCI whiteout deletes binary in later layer',
			{
				ociExtraLayersByPlatform: {
					'linux/amd64': [[{ name: 'usr/local/bin/.wh.umbel-first-party', text: '' }]],
				},
			},
			/missing \/usr\/local\/bin\/umbel-first-party/i,
		],
		[
			'OCI opaque whiteout clears ancestor dir in later layer',
			{
				ociExtraLayersByPlatform: {
					'linux/arm64': [[{ name: 'usr/local/bin/.wh..wh..opq', text: '' }]],
				},
			},
			/missing \/usr\/local\/bin\/umbel-first-party/i,
		],
		[
			'OCI later layer replaces binary with symlink',
			{
				ociExtraLayersByPlatform: {
					'linux/amd64': [[{ name: 'usr/local/bin/umbel-first-party', linkname: '/bin/sh' }]],
				},
			},
			/non-regular entry/i,
		],
		[
			'OCI later layer replaces ancestor dir with symlink',
			{
				ociExtraLayersByPlatform: {
					'linux/amd64': [[{ name: 'usr/local/bin', linkname: '/tmp' }]],
				},
			},
			/non-directory entry/i,
		],
		[
			'OCI inner layer contains path traversal member',
			{
				ociExtraLayersByPlatform: {
					'linux/amd64': [[{ name: '../escape', text: 'bad' }]],
				},
			},
			/Unsafe archive member/i,
		],
		['OCI layer blob digest mismatch', { tamperBlobDigest: true }, /blob digest mismatch/i],
		[
			'OCI config runs as root',
			{ ociConfigOverridesByPlatform: { 'linux/amd64': { config: { User: '0:0' } } } },
			/User must be 10001:10001/i,
		],
		[
			'OCI config missing MCP server name label',
			{ ociConfigOverridesByPlatform: { 'linux/arm64': { config: { Labels: {} } } } },
			/label io\.modelcontextprotocol\.server\.name/i,
		],
		[
			'OCI config missing EXPOSE 7410/tcp',
			{ ociConfigOverridesByPlatform: { 'linux/amd64': { config: { ExposedPorts: {} } } } },
			/ExposedPorts must include '7410\/tcp'/i,
		],
		[
			'OCI config declares HEALTHCHECK',
			{
				ociConfigOverridesByPlatform: {
					'linux/amd64': { config: { Healthcheck: { Test: ['CMD', 'true'] } } },
				},
			},
			/must not declare HEALTHCHECK/i,
		],
	]) {
		test(`Umbel: ${label} rejects before publish`, async (t) => {
			const candidate = await fixture(t, 'umbel', (_unit, _selected, targets) => {
				if (enableWindows) {
					targets.targets.find((entry) => entry.target === 'x86_64-pc-windows-msvc').enabled = true;
				}
			});
			await candidate.umbelArtifacts(options);
			rejected(await candidate.check(['--artifacts', candidate.artifacts]), pattern);
		});
	}

	test('Umbel: preview maturity rejects non-preview tags and accepts direct OCI index, nested index, gzipped layers, and artifacts-only mode', async (t) => {
		const stableCandidate = await fixture(t, 'umbel', () => {}, '0.1.0');
		rejected(await stableCandidate.check(), /requires an X\.Y\.Z-preview\.N version/);

		await Promise.all(
			[
				['direct OCI index.json', { ociLayout: 'index' }],
				['nested OCI image index (skopeo/merge layout)', { ociLayout: 'nested-index' }],
				['gzipped OCI layers', { ociLayout: 'nested-index', ociLayerMode: 'w:gz' }],
			].map(async ([label, opts]) => {
				const candidate = await fixture(t, 'umbel');
				await candidate.umbelArtifacts(opts);
				const res = await candidate.check(['--artifacts', candidate.artifacts]);
				assert.equal(res.status, 0, `${label}: ${res.stderr}`);
				const receipt = JSON.parse(res.stdout);
				assert.match(receipt.ociConfigDigests['linux/amd64'], /^sha256:[0-9a-f]{64}$/);
				assert.match(receipt.ociConfigDigests['linux/arm64'], /^sha256:[0-9a-f]{64}$/);
			})
		);

		// --artifacts-only inspects artifacts without requiring --tag (used on PR / main builds).
		const prCandidate = await fixture(t, 'umbel');
		await prCandidate.umbelArtifacts({ ociLayout: 'nested-index' });
		const prRes = await pythonPool.guard([
			'--root',
			prCandidate.root,
			'--unit',
			'umbel-first-party',
			'--route',
			'github-release-oci',
			'--artifacts-only',
			'--artifacts',
			prCandidate.artifacts,
		]);
		assert.equal(prRes.status, 0, prRes.stderr);
	});

	async function writeRawZip(file, entries) {
		const result = await pythonPool.rawZip({ file, entries });
		assert.equal(result.status, 0, result.stderr);
	}

	// Benign Info-ZIP Extended Timestamp (0x5455): 9 bytes (mtime+atime) in LFH, 5 bytes (mtime) in CD.
	const benignExtTimestampCdB64 = Buffer.from([
		0x55, 0x54, 0x05, 0x00, 0x03, 0x80, 0x16, 0x53, 0x65,
	]).toString('base64');
	const benignExtTimestampLfhB64 = Buffer.from([
		0x55, 0x54, 0x09, 0x00, 0x03, 0x80, 0x16, 0x53, 0x65, 0x80, 0x16, 0x53, 0x65,
	]).toString('base64');

	test('release-native.py inspect_python validates wheel orig_filename, 0x7075 Unicode Path metadata, and local headers (#5256)', async (t) => {
		const candidate = await fixture(t, 'python');
		await candidate.pythonArtifacts();
		const wheelPath = join(candidate.artifacts, `${candidate.stem}-py3-none-any.whl`);
		const metadataEntry = {
			name: `${candidate.stem}.dist-info/METADATA`,
			text: `Metadata-Version: 2.1\nName: ${tracks.python.name}\nVersion: ${candidate.version}\n`,
			mode: 0o644,
		};

		// Positive control: valid wheel with consistent 0x7075, benign 0x5455 timestamps, and UTF-8 member passes.
		await writeRawZip(wheelPath, [
			{
				...metadataEntry,
				cdExtraB64: benignExtTimestampCdB64,
				lfhExtraB64: benignExtTimestampLfhB64,
				cdUnicodePaths: [{ name: metadataEntry.name }],
				lfhUnicodePaths: [{ name: metadataEntry.name }],
			},
			{
				name: 'afd/__init__.py',
				text: '# fixture\n',
				mode: 0o644,
				cdUnicodePaths: [{ name: 'afd/__init__.py' }],
			},
			{
				name: 'afd/café.py',
				cdFlags: 0x800,
				text: '# utf8\n',
				mode: 0o644,
				cdUnicodePaths: [{ name: 'afd/café.py' }],
			},
		]);
		const validRes = await candidate.check(['--artifacts', candidate.artifacts]);
		assert.equal(validRes.status, 0, validRes.stderr);

		for (const [label, extraEntry, expectedRawNeedle, pattern] of [
			[
				'cd-nul-truncation',
				{
					cdNameB64: Buffer.from('afd/__init__.py\x00/../evil', 'utf8').toString('base64'),
					text: '# bad\n',
				},
				Buffer.from('afd/__init__.py\x00/../evil', 'utf8'),
				/Unsafe archive member/,
			],
			[
				'cd-backslash',
				{
					cdNameB64: Buffer.from('afd\\evil.py', 'utf8').toString('base64'),
					text: '# bad\n',
				},
				Buffer.from('afd\\evil.py', 'utf8'),
				/Unsafe archive member/,
			],
			[
				'unicode-path-nul-truncation',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdUnicodePaths: [{ name: 'afd/__init__.py\x00/../evil' }],
				},
				Buffer.from('afd/__init__.py\x00/../evil', 'utf8'),
				/Unsafe archive member/,
			],
			[
				'unicode-path-backslash',
				{
					name: 'afd/sub.py',
					text: '# bad\n',
					cdUnicodePaths: [{ name: 'afd\\sub.py' }],
				},
				Buffer.from('afd\\sub.py', 'utf8'),
				/Unsafe archive member/,
			],
			[
				'unicode-path-inconsistent-name',
				{
					name: 'afd/benign.py',
					text: '# bad\n',
					cdUnicodePaths: [{ name: 'afd/__init__.py' }],
				},
				Buffer.from('afd/benign.py', 'utf8'),
				/Inconsistent ZIP Unicode Path/,
			],
			[
				'unicode-path-crc-mismatch',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdUnicodePaths: [{ name: 'afd/__init__.py', crc: 0xdeadbeef }],
				},
				Buffer.from([0x75, 0x70]),
				/Inconsistent ZIP Unicode Path.*CRC/,
			],
			[
				'unicode-path-bad-version',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdUnicodePaths: [{ name: 'afd/__init__.py', version: 2 }],
				},
				Buffer.from([0x75, 0x70]),
				/Unsupported ZIP Unicode Path/,
			],
			[
				'unicode-path-empty',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdUnicodePaths: [{ name: '' }],
				},
				Buffer.from([0x75, 0x70]),
				/Empty ZIP Unicode Path/,
			],
			[
				'unicode-path-duplicate',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdUnicodePaths: [{ name: '../evil.py' }, { name: 'afd/__init__.py' }],
				},
				Buffer.from('../evil.py', 'utf8'),
				/Duplicate ZIP Unicode Path/,
			],
			[
				'lfh-name-mismatch-on-unread-member',
				{
					name: 'afd/__init__.py',
					lfhNameB64: Buffer.from('afd/evil.py', 'utf8').toString('base64'),
					text: '# bad\n',
				},
				Buffer.from('afd/evil.py', 'utf8'),
				/Inconsistent ZIP member name/,
			],
			[
				'lfh-unicode-path-mismatch',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdUnicodePaths: [],
					lfhUnicodePaths: [{ name: 'afd/other.py' }],
				},
				Buffer.from('afd/other.py', 'utf8'),
				/Inconsistent ZIP Unicode Path/,
			],
			[
				'lfh-truncated-extra-header',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdExtraB64: '',
					lfhExtraB64: Buffer.from([0x75, 0x70]).toString('base64'),
				},
				Buffer.from([0x75, 0x70]),
				/Malformed ZIP extra field header/,
			],
			[
				'lfh-short-unicode-path-extra',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdExtraB64: '',
					// 0x7075 header with 3-byte payload (< 5 required for version + CRC32).
					lfhExtraB64: Buffer.from([0x75, 0x70, 0x03, 0x00, 0x01, 0x00, 0x00]).toString('base64'),
				},
				Buffer.from([0x75, 0x70, 0x03, 0x00]),
				/Malformed ZIP Unicode Path extra field/,
			],
			[
				'lfh-invalid-utf8-unicode-path',
				{
					name: 'afd/__init__.py',
					text: '# bad\n',
					cdUnicodePaths: [],
					lfhUnicodePaths: [{ nameB64: Buffer.from([0xff, 0xfe]).toString('base64') }],
				},
				Buffer.from([0xff, 0xfe]),
				/Malformed ZIP Unicode Path extra field \(0x7075\) UTF-8/,
			],
		]) {
			await writeRawZip(wheelPath, [metadataEntry, extraEntry]);
			const rawBytes = readFileSync(wheelPath);
			assert.ok(
				rawBytes.includes(expectedRawNeedle),
				`wheel fixture ${label} must preserve raw bytes in archive`
			);
			rejected(await candidate.check(['--artifacts', candidate.artifacts]), pattern);
		}
	});

	test('release-native.py inspect_python rejects Windows drive-qualified wheel member names (#5256)', async (t) => {
		const candidate = await fixture(t, 'python');
		await candidate.pythonArtifacts();
		const wheelPath = join(candidate.artifacts, `${candidate.stem}-py3-none-any.whl`);
		const metadataEntry = {
			name: `${candidate.stem}.dist-info/METADATA`,
			text: `Metadata-Version: 2.1\nName: ${tracks.python.name}\nVersion: ${candidate.version}\n`,
			mode: 0o644,
		};

		for (const name of [
			'C:/docs/manual.txt',
			'C:relative.txt',
			'./C:/docs/manual.txt',
			'./C:relative.txt',
		]) {
			await writeRawZip(wheelPath, [metadataEntry, { name, text: '# bad\n' }]);
			assert.ok(readFileSync(wheelPath).includes(Buffer.from(name, 'utf8')));
			rejected(
				await candidate.check(['--artifacts', candidate.artifacts]),
				/Unsafe archive member/
			);
		}
	});

	test('release-native.py inspect_python rejects mixed UTF-8 flag encoding across wheel headers (#5256)', async (t) => {
		const candidate = await fixture(t, 'python');
		await candidate.pythonArtifacts();
		const wheelPath = join(candidate.artifacts, `${candidate.stem}-py3-none-any.whl`);
		const metadataEntry = {
			name: `${candidate.stem}.dist-info/METADATA`,
			text: `Metadata-Version: 2.1\nName: ${tracks.python.name}\nVersion: ${candidate.version}\n`,
			mode: 0o644,
		};

		await writeRawZip(wheelPath, [
			metadataEntry,
			{
				// CP437 0x82 = 'é' in CD (flag_bits=0) vs UTF-8 0xc3 0xa9 in LFH (flag_bits=0x800).
				cdNameB64: Buffer.from([
					0x61, 0x66, 0x64, 0x2f, 0x52, 0x82, 0x73, 0x75, 0x6d, 0x82, 0x2e, 0x74, 0x78, 0x74,
				]).toString('base64'),
				lfhNameB64: Buffer.from('afd/Résumé.txt', 'utf8').toString('base64'),
				cdFlags: 0,
				lfhFlags: 0x800,
				text: '# mixed encoding\n',
			},
		]);
		assert.ok(readFileSync(wheelPath).includes(Buffer.from('afd/Résumé.txt', 'utf8')));
		rejected(
			await candidate.check(['--artifacts', candidate.artifacts]),
			/Inconsistent ZIP UTF-8 flag/
		);
	});

	test('release-native.py _read_umbel_archive validates Umbel ZIP orig_filename, 0x7075 Unicode Path metadata, and local headers (#5256)', async (t) => {
		const candidate = await fixture(t, 'umbel', (_unit, _selected, targets) => {
			targets.targets.find((entry) => entry.target === 'x86_64-pc-windows-msvc').enabled = true;
		});
		await candidate.umbelArtifacts();
		const winStem = `umbel-${candidate.version}-x86_64-pc-windows-msvc`;
		const winZipName = `${winStem}.zip`;
		const winZipPath = join(candidate.artifacts, winZipName);
		const peB64 = fakePe32Plus().toString('base64');

		const baseEntries = () => [
			{ name: `${winStem}/umbel-first-party.exe`, b64: peB64, mode: 0o755 },
			{ name: `${winStem}/umbel-hook.exe`, b64: peB64, mode: 0o755 },
			{ name: `${winStem}/LICENSE`, text: 'MIT Fixture License\n', mode: 0o644 },
			{ name: `${winStem}/README.md`, text: '# umbel\n', mode: 0o644 },
		];

		const rewriteWinZipAndChecksums = async (entries) => {
			await writeRawZip(winZipPath, entries);
			const newDigest = sha256File(winZipPath);
			const newLine = `${newDigest}  ${winZipName}\n`;
			writeFileSync(join(candidate.artifacts, `${winZipName}.sha256`), newLine);
			const sumsPath = join(candidate.artifacts, 'SHA256SUMS');
			const updatedSums = readFileSync(sumsPath, 'utf8')
				.split('\n')
				.map((line) => (line.endsWith(`  ${winZipName}`) ? `${newDigest}  ${winZipName}` : line))
				.join('\n');
			writeFileSync(sumsPath, updatedSums);
		};

		// Positive control: valid Umbel ZIP with consistent 0x7075 and benign 0x5455 timestamps passes.
		await rewriteWinZipAndChecksums(
			baseEntries().map((entry) => ({
				...entry,
				cdExtraB64: benignExtTimestampCdB64,
				lfhExtraB64: benignExtTimestampLfhB64,
				cdUnicodePaths: [{ name: entry.name }],
				lfhUnicodePaths: [{ name: entry.name }],
			}))
		);
		const validRes = await candidate.check(['--artifacts', candidate.artifacts]);
		assert.equal(validRes.status, 0, validRes.stderr);

		for (const [label, mutateEntries, expectedRawNeedle, pattern] of [
			[
				'cd-nul-truncation',
				(entries) => {
					entries[3] = {
						cdNameB64: Buffer.from(`${winStem}/README.md\x00/../evil`, 'utf8').toString('base64'),
						text: '# umbel\n',
						mode: 0o644,
					};
				},
				Buffer.from(`${winStem}/README.md\x00/../evil`, 'utf8'),
				/Unsafe archive member/,
			],
			[
				'cd-backslash',
				(entries) => {
					entries.push({
						cdNameB64: Buffer.from(`${winStem}\\evil.exe`, 'utf8').toString('base64'),
						text: 'bad',
						mode: 0o644,
					});
				},
				Buffer.from(`${winStem}\\evil.exe`, 'utf8'),
				/Unsafe archive member/,
			],
			[
				'unicode-path-nul-truncation',
				(entries) => {
					entries[3].cdUnicodePaths = [{ name: `${winStem}/README.md\x00/../evil` }];
				},
				Buffer.from(`${winStem}/README.md\x00/../evil`, 'utf8'),
				/Unsafe archive member/,
			],
			[
				'unicode-path-backslash',
				(entries) => {
					entries[3].cdUnicodePaths = [{ name: `${winStem}\\README.md` }];
				},
				Buffer.from(`${winStem}\\README.md`, 'utf8'),
				/Unsafe archive member/,
			],
			[
				'unicode-path-inconsistent-name',
				(entries) => {
					entries[3] = {
						name: `${winStem}/benign.txt`,
						text: '# umbel\n',
						mode: 0o644,
						cdUnicodePaths: [{ name: `${winStem}/README.md` }],
					};
				},
				Buffer.from(`${winStem}/benign.txt`, 'utf8'),
				/Inconsistent ZIP Unicode Path/,
			],
			[
				'unicode-path-crc-mismatch',
				(entries) => {
					entries[3].cdUnicodePaths = [{ name: `${winStem}/README.md`, crc: 0x12345678 }];
				},
				Buffer.from([0x75, 0x70]),
				/Inconsistent ZIP Unicode Path.*CRC/,
			],
			[
				'unicode-path-bad-version',
				(entries) => {
					entries[3].cdUnicodePaths = [{ name: `${winStem}/README.md`, version: 2 }];
				},
				Buffer.from([0x75, 0x70]),
				/Unsupported ZIP Unicode Path/,
			],
			[
				'unicode-path-empty',
				(entries) => {
					entries[3].cdUnicodePaths = [{ name: '' }];
				},
				Buffer.from([0x75, 0x70]),
				/Empty ZIP Unicode Path/,
			],
			[
				'unicode-path-duplicate',
				(entries) => {
					entries[3].cdUnicodePaths = [{ name: '../evil.md' }, { name: `${winStem}/README.md` }];
				},
				Buffer.from('../evil.md', 'utf8'),
				/Duplicate ZIP Unicode Path/,
			],
			[
				'lfh-unicode-path-mismatch',
				(entries) => {
					entries[3].cdUnicodePaths = [];
					entries[3].lfhUnicodePaths = [{ name: `${winStem}/other.md` }];
				},
				Buffer.from(`${winStem}/other.md`, 'utf8'),
				/Inconsistent ZIP Unicode Path/,
			],
		]) {
			const entries = baseEntries();
			mutateEntries(entries);
			await rewriteWinZipAndChecksums(entries);
			const rawBytes = readFileSync(winZipPath);
			assert.ok(
				rawBytes.includes(expectedRawNeedle),
				`Umbel ZIP fixture ${label} must preserve raw bytes in archive`
			);
			rejected(await candidate.check(['--artifacts', candidate.artifacts]), pattern);
		}
	});

	test('release-native.py safe_zip_members rejects normalized filename divergence from orig_filename (#5256)', async () => {
		const result = await pythonPool.exec(`
import importlib.util, pathlib, struct, zipfile, zlib

spec = importlib.util.spec_from_file_location('release_native', pathlib.Path(${JSON.stringify(guard)}))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

def expect_error(label, members, needle):
    try:
        mod.safe_zip_members(members)
    except ValueError as err:
        if needle not in str(err):
            raise AssertionError(f'{label}: expected {needle!r} in {str(err)!r}')
    else:
        raise AssertionError(f'{label}: expected ValueError containing {needle!r}')

# Simulates Windows zipfile._sanitize_filename rewriting \\\\ to / in member.filename.
win_backslash = zipfile.ZipInfo('stem/evil.exe')
win_backslash.orig_filename = 'stem\\\\evil.exe'
win_backslash.filename = 'stem/evil.exe'
expect_error('win-backslash-sanitized', [win_backslash], 'Unsafe archive member')

# Simulates Windows _decodeExtra sanitizing 0x7075 backslash into forward slash so orig == filename.
win_up_backslash = zipfile.ZipInfo('stem/ok.exe')
win_up_backslash.orig_filename = 'stem/ok.exe'
win_up_backslash.filename = 'stem/ok.exe'
up_payload = struct.pack('<BL', 1, zlib.crc32(b'stem/ok.exe') & 0xFFFFFFFF) + b'stem\\\\ok.exe'
win_up_backslash.extra = struct.pack('<HH', 0x7075, len(up_payload)) + up_payload
expect_error('win-0x7075-backslash-sanitized', [win_up_backslash], 'Unsafe archive member')

# Generic orig_filename != filename divergence fails closed.
divergent = zipfile.ZipInfo('stem/a.txt')
divergent.orig_filename = 'stem/a.txt'
divergent.filename = 'stem/b.txt'
expect_error('orig-vs-filename-divergence', [divergent], 'Inconsistent ZIP member name')

# Consistent ZipInfo with matching 0x7075 passes.
clean = zipfile.ZipInfo('stem/ok.exe')
clean.orig_filename = 'stem/ok.exe'
clean.filename = 'stem/ok.exe'
clean_payload = struct.pack('<BL', 1, zlib.crc32(b'stem/ok.exe') & 0xFFFFFFFF) + b'stem/ok.exe'
clean.extra = struct.pack('<HH', 0x7075, len(clean_payload)) + clean_payload
mod.safe_zip_members([clean])

# Passing an open in-memory ZipFile validates local headers from the same stream without reopening a path.
import io
buf = io.BytesIO()
with zipfile.ZipFile(buf, 'w') as zout:
    zout.writestr('stem/ok.exe', b'payload')
buf.seek(0)
with zipfile.ZipFile(buf, 'r') as zin:
    mod.safe_zip_members(zin.infolist(), zin)
`);
		assert.equal(result.status, 0, result.stderr);
	});

	test('pack-umbel-release.py emits target matrix, packs multi-platform archives, assembles two-platform OCI index, checks preview monotonicity, renders notes, and inspects GHCR fail-closed', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-pack-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		// 1. matrix subcommand reflects scripts/release/umbel-targets.json.
		const matrixRes = await pythonPool.packer(['matrix', '--root', '.']);
		assert.equal(matrixRes.status, 0, matrixRes.stderr);
		const matrices = JSON.parse(matrixRes.stdout);
		assert.deepEqual(
			matrices.build.map((row) => row.target),
			[
				'x86_64-unknown-linux-gnu',
				'aarch64-unknown-linux-gnu',
				'universal-apple-darwin',
				'x86_64-pc-windows-msvc',
			]
		);
		assert.deepEqual(
			matrices.smoke.map((row) => `${row.target}@${row.runner}`),
			[
				'x86_64-unknown-linux-gnu@ubuntu-24.04',
				'aarch64-unknown-linux-gnu@ubuntu-24.04-arm',
				'universal-apple-darwin@macos-15',
				'universal-apple-darwin@macos-15-intel',
				'x86_64-pc-windows-msvc@windows-2025',
			]
		);

		// 2. Pack all 4 targets (including Windows zip + PE32+) and verify --stage-docker guards.
		const rawDir = join(dir, 'raw');
		const outDir = join(dir, 'assembled');
		const stageDir = join(dir, 'docker-ctx');
		mkdirSync(rawDir, { recursive: true });
		const bins = {
			'x86_64-unknown-linux-gnu': [fakeElf(62, 'fp-amd64'), fakeElf(62, 'hook-amd64')],
			'aarch64-unknown-linux-gnu': [fakeElf(183, 'fp-arm64'), fakeElf(183, 'hook-arm64')],
			'universal-apple-darwin': [fakeMachOUniversal(), fakeMachOUniversal()],
			'x86_64-pc-windows-msvc': [fakePe32Plus(), fakePe32Plus()],
		};
		await Promise.all(
			Object.entries(bins).map(async ([target, [fpBuf, hookBuf]]) => {
				const ext = target.includes('windows') ? '.exe' : '';
				const fpPath = join(dir, `${target}-fp${ext}`);
				const hookPath = join(dir, `${target}-hook${ext}`);
				writeFileSync(fpPath, fpBuf);
				writeFileSync(hookPath, hookBuf);
				const packArgs = [
					'pack',
					'--root',
					'.',
					'--target',
					target,
					'--binary',
					fpPath,
					'--hook-binary',
					hookPath,
					'--version',
					'0.1.0-preview.1',
					'--output-dir',
					rawDir,
				];
				if (target === 'x86_64-unknown-linux-gnu') {
					packArgs.push('--stage-docker', stageDir);
				}
				const packed = await pythonPool.packer(packArgs);
				assert.equal(packed.status, 0, `${target}: ${packed.stderr}`);
				assert.match(packed.stdout, /binary_bytes=\d+/);
				assert.match(packed.stdout, /hook_bytes=\d+/);
			})
		);
		assert.equal(
			readFileSync(join(stageDir, 'umbel-first-party')).equals(bins['x86_64-unknown-linux-gnu'][0]),
			true
		);

		// --stage-docker refuses non-OCI targets (macOS / Windows) and pack() rejects leading-zero versions.
		const [badStage, badPack] = await Promise.all([
			pythonPool.packer([
				'pack',
				'--root',
				'.',
				'--target',
				'universal-apple-darwin',
				'--binary',
				join(dir, 'universal-apple-darwin-fp'),
				'--hook-binary',
				join(dir, 'universal-apple-darwin-hook'),
				'--version',
				'0.1.0-preview.1',
				'--output-dir',
				join(dir, 'bad-stage'),
				'--stage-docker',
				join(dir, 'bad-ctx'),
			]),
			pythonPool.packer([
				'pack',
				'--root',
				'.',
				'--target',
				'x86_64-unknown-linux-gnu',
				'--binary',
				join(dir, 'x86_64-unknown-linux-gnu-fp'),
				'--hook-binary',
				join(dir, 'x86_64-unknown-linux-gnu-hook'),
				'--version',
				'01.0.0-preview.01',
				'--output-dir',
				join(dir, 'bad-ver'),
			]),
		]);
		assert.equal(badStage.status, 1);
		assert.match(badStage.stderr, /only valid for OCI targets/);
		assert.equal(badPack.status, 1);
		assert.match(badPack.stderr, /Unsupported SemVer/);

		// 3. Build two single-platform Linux OCI tars, run `assemble`, and inspect end-to-end with release-native.py!
		const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');
		const makeSingleOci = async (arch, binBuf, { nestedWithUnknown = false } = {}) => {
			const layerPath = join(dir, `layer-${arch}.tar`);
			const layerRes = await pythonPool.archive({
				file: layerPath,
				mode: 'w',
				entries: [
					{
						name: 'usr/local/bin/umbel-first-party',
						b64: binBuf.toString('base64'),
						mode: 0o755,
					},
				],
			});
			assert.equal(layerRes.status, 0, layerRes.stderr);
			const layerBytes = readFileSync(layerPath);
			const layerHex = sha256Buf(layerBytes);
			const cfgBytes = Buffer.from(
				JSON.stringify({
					os: 'linux',
					architecture: arch,
					config: {
						Entrypoint: ['/usr/local/bin/umbel-first-party'],
						User: '10001:10001',
						Env: ['UMBEL_WORKSPACE=/data'],
						Labels: { 'io.modelcontextprotocol.server.name': 'io.github.lushly-dev/umbel' },
						ExposedPorts: { '7410/tcp': {} },
					},
				})
			);
			const cfgHex = sha256Buf(cfgBytes);
			const manifestBytes = Buffer.from(
				JSON.stringify({
					schemaVersion: 2,
					mediaType: 'application/vnd.oci.image.manifest.v1+json',
					config: {
						mediaType: 'application/vnd.oci.image.config.v1+json',
						digest: `sha256:${cfgHex}`,
						size: cfgBytes.length,
					},
					layers: [
						{
							mediaType: 'application/vnd.oci.image.layer.v1.tar',
							digest: `sha256:${layerHex}`,
							size: layerBytes.length,
						},
					],
				})
			);
			const manifestHex = sha256Buf(manifestBytes);
			const ociFile = `umbel-first-party-0.1.0-preview.1-linux-${arch}.oci.tar`;
			const ociPath = join(rawDir, ociFile);
			const extraEntries = [];
			let topManifests;
			if (nestedWithUnknown) {
				// Exercise Docker 29 BuildKit nested OCI index containing an os:"unknown" attestation descriptor.
				const innerIndexBytes = Buffer.from(
					JSON.stringify({
						schemaVersion: 2,
						mediaType: 'application/vnd.oci.image.index.v1+json',
						manifests: [
							{
								mediaType: 'application/vnd.oci.image.manifest.v1+json',
								digest: `sha256:${'0'.repeat(64)}`,
								size: 16,
								platform: { os: 'unknown', architecture: 'unknown' },
							},
							{
								mediaType: 'application/vnd.oci.image.manifest.v1+json',
								digest: `sha256:${manifestHex}`,
								size: manifestBytes.length,
								platform: { os: 'linux', architecture: arch },
							},
						],
					})
				);
				const innerIndexHex = sha256Buf(innerIndexBytes);
				extraEntries.push({
					name: `blobs/sha256/${innerIndexHex}`,
					b64: innerIndexBytes.toString('base64'),
					mode: 0o644,
				});
				topManifests = [
					{
						mediaType: 'application/vnd.oci.image.index.v1+json',
						digest: `sha256:${innerIndexHex}`,
						size: innerIndexBytes.length,
					},
				];
			} else {
				topManifests = [
					{
						mediaType: 'application/vnd.oci.image.manifest.v1+json',
						digest: `sha256:${manifestHex}`,
						size: manifestBytes.length,
						platform: { os: 'linux', architecture: arch },
					},
				];
			}
			const tarRes = await pythonPool.archive({
				file: ociPath,
				mode: 'w',
				entries: [
					{
						name: 'oci-layout',
						text: JSON.stringify({ imageLayoutVersion: '1.0.0' }),
						mode: 0o644,
					},
					{
						name: 'index.json',
						text: JSON.stringify({
							schemaVersion: 2,
							manifests: topManifests,
						}),
						mode: 0o644,
					},
					{ name: `blobs/sha256/${layerHex}`, b64: layerBytes.toString('base64'), mode: 0o644 },
					{ name: `blobs/sha256/${cfgHex}`, b64: cfgBytes.toString('base64'), mode: 0o644 },
					{
						name: `blobs/sha256/${manifestHex}`,
						b64: manifestBytes.toString('base64'),
						mode: 0o644,
					},
					...extraEntries,
				],
			});
			assert.equal(tarRes.status, 0, tarRes.stderr);
			writeFileSync(join(rawDir, `${ociFile}.sha256`), `${sha256File(ociPath)}  ${ociFile}\n`);
		};
		await Promise.all([
			makeSingleOci('amd64', bins['x86_64-unknown-linux-gnu'][0]),
			makeSingleOci('arm64', bins['aarch64-unknown-linux-gnu'][0], { nestedWithUnknown: true }),
		]);

		const assembled = await pythonPool.packer([
			'assemble',
			'--root',
			'.',
			'--version',
			'0.1.0-preview.1',
			'--input-dir',
			rawDir,
			'--output-dir',
			outDir,
		]);
		assert.equal(assembled.status, 0, assembled.stderr);
		assert.match(
			assembled.stdout,
			/oci_index_tar=umbel-first-party-0\.1\.0-preview\.1-oci-index\.tar/
		);
		const assembledDigestMatch = assembled.stdout.match(/oci_index_digest=(sha256:[0-9a-f]{64})/);
		assert.ok(assembledDigestMatch, `Missing oci_index_digest in output: ${assembled.stdout}`);
		const assembledDigest = assembledDigestMatch[1];

		// Verify assembled OCI index normalizes uncompressed layers to gzip for skopeo --preserve-digests.
		const [layerCheck, inspected] = await Promise.all([
			pythonPool.exec(
				[
					'import json, sys, tarfile',
					'with tarfile.open(sys.argv[1], "r:*") as tf:',
					'  idx = json.loads(tf.extractfile("index.json").read())',
					'  merged = json.loads(tf.extractfile("blobs/sha256/" + idx["manifests"][0]["digest"].split(":")[1]).read())',
					'  for desc in merged["manifests"]:',
					'    m = json.loads(tf.extractfile("blobs/sha256/" + desc["digest"].split(":")[1]).read())',
					'    for layer in m["layers"]:',
					'      assert layer["mediaType"].endswith("+gzip") or layer["mediaType"].endswith(".gzip"), layer',
					'      blob = tf.extractfile("blobs/sha256/" + layer["digest"].split(":")[1]).read()',
					'      assert blob[:2] == b"\\x1f\\x8b", f"Layer not gzip-compressed: {layer}"',
				].join('\n'),
				[join(outDir, 'umbel-first-party-0.1.0-preview.1-oci-index.tar')]
			),
			pythonPool.guard([
				'--root',
				'.',
				'--unit',
				'umbel-first-party',
				'--route',
				'github-release-oci',
				'--artifacts-only',
				'--artifacts',
				outDir,
			]),
		]);
		assert.equal(layerCheck.status, 0, layerCheck.stderr);
		assert.equal(inspected.status, 0, inspected.stderr);
		const inspectedJson = JSON.parse(inspected.stdout);
		assert.equal(inspectedJson.ociIndexDigest, assembledDigest);
		assert.deepEqual(Object.keys(inspectedJson.ociConfigDigests).sort(), [
			'linux/amd64',
			'linux/arm64',
		]);

		// Monotonic :preview tag checks (including malformed historical tags, stable tags, and non-preview candidates).
		const sizesPath = join(dir, 'sizes.json');
		writeFileSync(
			sizesPath,
			JSON.stringify({
				'x86_64-unknown-linux-gnu': { first_party_bytes: 42 * 1024 * 1024, hook_bytes: 512 * 1024 },
			})
		);
		const [advNew, advOld, advBehindStable, advNonPreview, notes, badCommit] = await Promise.all([
			pythonPool.packer(['should-advance-preview', '--version', '0.1.0-preview.2'], {
				input: '0.1.0-preview.0\n0.1.0-preview.01\n0.1.0-preview.1\n',
			}),
			pythonPool.packer(['should-advance-preview', '--version', '0.1.0-preview.1'], {
				input: '0.1.0-preview.0\n0.1.0-preview.2\n',
			}),
			pythonPool.packer(['should-advance-preview', '--version', '0.1.0-preview.3'], {
				input: '0.1.0\n',
			}),
			pythonPool.packer(['should-advance-preview', '--version', '0.1.0'], { input: '' }),
			pythonPool.packer([
				'release-notes',
				'--root',
				'.',
				'--version',
				'0.1.0-preview.1',
				'--commit',
				'0'.repeat(40),
				'--checksums',
				join(outDir, 'SHA256SUMS'),
				'--image-digest',
				`sha256:${'b'.repeat(64)}`,
				'--sizes',
				sizesPath,
				'--security-advisory',
				'GHSA-0000-0000-0000',
			]),
			pythonPool.packer([
				'release-notes',
				'--root',
				'.',
				'--version',
				'0.1.0-preview.0',
				'--commit',
				'not-a-sha',
				'--checksums',
				join(outDir, 'SHA256SUMS'),
				'--image-digest',
				`sha256:${'b'.repeat(64)}`,
			]),
		]);
		assert.equal(advNew.status, 0, advNew.stderr);
		assert.equal(advNew.stdout.trim(), 'true');
		assert.equal(advOld.status, 0, advOld.stderr);
		assert.equal(advOld.stdout.trim(), 'false');
		assert.equal(advBehindStable.status, 0, advBehindStable.stderr);
		assert.equal(advBehindStable.stdout.trim(), 'false');
		assert.equal(advNonPreview.status, 1);
		assert.match(advNonPreview.stderr, /X\.Y\.Z-preview\.N/);

		assert.equal(notes.status, 0, notes.stderr);
		assert.match(notes.stdout, /## \[Security\]/);
		assert.match(notes.stdout, /umbel-0\.1\.0-preview\.1-x86_64-unknown-linux-gnu\.tar\.gz/);
		assert.match(notes.stdout, /umbel-0\.1\.0-preview\.1-aarch64-unknown-linux-gnu\.tar\.gz/);
		assert.match(notes.stdout, /umbel-0\.1\.0-preview\.1-universal-apple-darwin\.tar\.gz/);
		assert.match(notes.stdout, /umbel-0\.1\.0-preview\.1-x86_64-pc-windows-msvc\.zip/);
		assert.match(notes.stdout, /42\.0 MiB/);
		assert.match(notes.stdout, /config_version = 10/);
		assert.match(notes.stdout, /workspace migrate backup=<new-dir>/);
		assert.match(notes.stdout, /reads `10`/);
		assert.match(notes.stdout, /no longer opens configuration versions `1..=9`/);
		assert.match(notes.stdout, /`store\.sqlite3` v6/);
		assert.match(notes.stdout, /VACUUM INTO/);
		assert.match(notes.stdout, /gh attestation verify/);
		assert.match(notes.stdout, /preview release/i);

		assert.equal(badCommit.status, 1);
		assert.match(badCommit.stderr, /40-hex Git commit SHA/);

		// Fail-closed GHCR v2 manifest inspection (200 direct, 404 absent, 500 fail-closed).
		const cfgDigest = `sha256:${'c'.repeat(64)}`;
		const directBody = `${JSON.stringify({ schemaVersion: 2, config: { digest: cfgDigest } })}\n`;
		const directDigest = `sha256:${createHash('sha256').update(directBody).digest('hex')}`;
		const server = createServer((req, res) => {
			if (req.url === '/v2/org/pkg/manifests/0.1.0-preview.0') {
				res.writeHead(200, {
					'Content-Type': 'application/vnd.oci.image.manifest.v1+json',
					'Docker-Content-Digest': directDigest,
				});
				res.end(directBody);
			} else if (req.url === '/v2/org/pkg/manifests/0.1.0-preview.1') {
				res.writeHead(404);
				res.end('not found');
			} else {
				res.writeHead(500);
				res.end('server error');
			}
		});
		await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
		t.after(() => server.close());
		const base = `http://127.0.0.1:${server.address().port}`;

		const [present, absent, failed] = await Promise.all([
			pythonPool.packer([
				'ghcr-inspect',
				'--repo',
				'org/pkg',
				'--tag',
				'0.1.0-preview.0',
				'--registry-base',
				base,
				'--token-url',
				'',
			]),
			pythonPool.packer([
				'ghcr-inspect',
				'--repo',
				'org/pkg',
				'--tag',
				'0.1.0-preview.1',
				'--registry-base',
				base,
				'--token-url',
				'',
			]),
			pythonPool.packer([
				'ghcr-inspect',
				'--repo',
				'org/pkg',
				'--tag',
				'0.1.0-preview.2',
				'--registry-base',
				base,
				'--token-url',
				'',
			]),
		]);
		assert.equal(present.status, 0, present.stderr);
		assert.deepEqual(JSON.parse(present.stdout), {
			status: 'present',
			digest: directDigest,
			configDigest: cfgDigest,
		});
		assert.equal(absent.status, 0, absent.stderr);
		assert.deepEqual(JSON.parse(absent.stdout), { status: 'absent' });
		assert.equal(failed.status, 1);
		assert.match(failed.stderr, /HTTP 500/);
	});
});

test('Umbel release workflow and Containerfile contracts preserve tags, pins, gates, environment, fail-closed checks and attestations', () => {
	const publish = readFileSync('.github/workflows/publish-umbel.yml', 'utf8');
	const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
	const umbel = readFileSync('.github/workflows/umbel.yml', 'utf8');
	const containerfile = readFileSync('endpoints/umbel/first-party/Containerfile', 'utf8');

	assert.match(
		containerfile,
		/io\.modelcontextprotocol\.server\.name="io\.github\.lushly-dev\/umbel"/
	);
	assert.match(containerfile, /^EXPOSE 7410$/m);
	assert.doesNotMatch(containerfile, /^HEALTHCHECK\b/m);
	assert.doesNotMatch(containerfile, /\bcargo\b/);

	for (const workflow of [publish, build]) {
		for (const line of workflow
			.split('\n')
			.filter((line) => line.includes('uses:') && !line.includes('uses: ./'))) {
			assert.match(line, /@[a-f0-9]{40} # v\d/);
		}
		assert.doesNotMatch(workflow, /ref: (main|master)\b/);
	}
	assert.match(publish, /push:\n\s+tags:\n\s+- 'umbel-v\*'/);
	assert.match(
		publish,
		/concurrency:\n\s+group: publish-umbel-release\n\s+cancel-in-progress: false/
	);
	assert.match(publish, /^permissions:\n {2}contents: read\n/m);
	assert.match(publish, /artifact-metadata: write/);
	assert.match(publish, /uses: \.\/\.github\/workflows\/umbel\.yml/);
	assert.match(publish, /uses: \.\/\.github\/workflows\/umbel-release-build\.yml/);
	assert.match(build, /--artifacts-only/);
	assert.match(build, /pack-umbel-release\.py matrix/);
	assert.match(build, /pack-umbel-release\.py assemble/);
	assert.match(build, /pack-umbel-release\.py bundle\b/);
	assert.match(build, /pack-umbel-release\.py bundle-inspect\b/);
	assert.match(build, /scripts\/release\/mcpb-cli-lock\.json/);
	assert.match(build, /npm ci --ignore-scripts/);
	assert.match(build, /mcpb" validate/);
	assert.match(build, /mcpb" info/);
	assert.match(build, /pack-umbel-release\.py check-server-json/);
	assert.match(build, /--dry-run/);
	assert.match(build, /serve --stdio --init-if-empty/);
	assert.doesNotMatch(build, /inputs\.ref/);
	assert.match(umbel, /^ {2}workflow_call:/m);
	assert.match(publish, /environment:\n\s+name: umbel-release/);
	assert.match(publish, /--verify-receipt/);
	assert.match(publish, /ghcr-inspect/);
	assert.match(publish, /skopeo copy --all --preserve-digests/);
	assert.match(publish, /--prerelease\b/);
	assert.match(publish, /--latest=false/);
	assert.match(publish, /--prerelease=false/);
	assert.match(publish, /should-advance-preview/);
	assert.match(publish, /should-advance-latest/);
	assert.match(publish, /ROLLING_TAG="preview"/);
	assert.match(publish, /ROLLING_TAG="latest"/);
	assert.match(publish, /actions\/attest@[a-f0-9]{40} # v\d/);
	assert.match(publish, /push-to-registry: true/);
	// MCP Registry publication is non-preview only, in umbel-release, with cosign verification (section 4.1).
	assert.match(publish, /^ {2}registry:\n/m);
	assert.match(publish, /if: \$\{\{ !contains\(needs\.version\.outputs\.version, '-'\) \}\}/);
	assert.match(publish, /sigstore\/cosign-installer@[a-f0-9]{40} # v\d/);
	assert.match(publish, /MCP_PUBLISHER_SHA256:\s+[a-f0-9]{64}/);
	assert.match(publish, /sha256sum -c -/);
	assert.match(publish, /cosign verify-blob/);
	assert.match(
		publish,
		/https:\/\/github\.com\/modelcontextprotocol\/registry\/\.github\/workflows\/release\.yml@refs\/tags\/\$\{MCP_PUBLISHER_VERSION\}/
	);
	assert.match(publish, /https:\/\/token\.actions\.githubusercontent\.com/);
	assert.match(publish, /login github-oidc/);
	assert.match(publish, /publish endpoints\/umbel\/first-party\/server\.json/);
	assert.match(publish, /check-server-json[\s\S]*--require-non-prerelease/);
	// Rolling tags advance only after both provenance attestations and GitHub Release succeed.
	assert.ok(
		publish.lastIndexOf('actions/attest@') < publish.indexOf('should-advance-preview'),
		':preview must advance after provenance attestations'
	);
	assert.ok(
		publish.indexOf('gh release create') < publish.indexOf('should-advance-preview'),
		':preview must advance after GitHub Release creation'
	);
	// Every checkout in publish-umbel.yml takes the exact tag ref with full history.
	const steps = publish.split('uses: actions/checkout@').slice(1);
	assert.ok(steps.length >= 3);
	for (const step of steps) {
		const block = step.split(/\n {6}- /)[0];
		assert.match(block, /^ {10}ref: \$\{\{ github\.ref \}\}$/m);
		assert.match(block, /^ {10}fetch-depth: 0$/m);
	}
});

test('publish-umbel.yml retry upload terminates missing.txt with newline and reads final line', () => {
	const publish = readFileSync('.github/workflows/publish-umbel.yml', 'utf8');
	assert.match(publish, /f"\{item\}\\n" for item in missing/);
	assert.match(publish, /while IFS= read -r missing_file \|\| \[ -n "\$missing_file" \]; do/);
});

describe('umbel ghcr inspection', { concurrency: TEST_CONCURRENCY }, () => {
	test('pack-umbel-release.py ghcr-inspect verifies multi-platform OCI index child digests and rejects malformed manifests', async (t) => {
		const cfgDigestAmd64 = `sha256:${'d'.repeat(64)}`;
		const cfgDigestArm64 = `sha256:${'1'.repeat(64)}`;
		const childBodyAmd64 = JSON.stringify({ schemaVersion: 2, config: { digest: cfgDigestAmd64 } });
		const childDigestAmd64 = `sha256:${createHash('sha256').update(childBodyAmd64).digest('hex')}`;
		const childBodyArm64 = JSON.stringify({ schemaVersion: 2, config: { digest: cfgDigestArm64 } });
		const childDigestArm64 = `sha256:${createHash('sha256').update(childBodyArm64).digest('hex')}`;
		const tamperedChildDigest = `sha256:${'e'.repeat(64)}`;

		const indexBody = JSON.stringify({
			schemaVersion: 2,
			mediaType: 'application/vnd.oci.image.index.v1+json',
			manifests: [
				{
					mediaType: 'application/vnd.oci.image.manifest.v1+json',
					digest: childDigestAmd64,
					platform: { os: 'linux', architecture: 'amd64' },
				},
				{
					mediaType: 'application/vnd.oci.image.manifest.v1+json',
					digest: childDigestArm64,
					platform: { os: 'linux', architecture: 'arm64' },
				},
				{
					mediaType: 'application/vnd.oci.image.manifest.v1+json',
					digest: `sha256:${'0'.repeat(64)}`,
					platform: { os: 'unknown', architecture: 'unknown' },
				},
			],
		});
		const indexDigest = `sha256:${createHash('sha256').update(indexBody).digest('hex')}`;

		const singlePlatformIndexBody = JSON.stringify({
			schemaVersion: 2,
			mediaType: 'application/vnd.oci.image.index.v1+json',
			manifests: [
				{
					mediaType: 'application/vnd.oci.image.manifest.v1+json',
					digest: childDigestAmd64,
					platform: { os: 'linux', architecture: 'amd64' },
				},
			],
		});

		const tamperedIndexBody = JSON.stringify({
			schemaVersion: 2,
			mediaType: 'application/vnd.oci.image.index.v1+json',
			manifests: [
				{
					mediaType: 'application/vnd.oci.image.manifest.v1+json',
					digest: tamperedChildDigest,
					platform: { os: 'linux', architecture: 'amd64' },
				},
			],
		});
		const nullConfigBody = JSON.stringify({ schemaVersion: 2, config: null });
		const nullManifestsBody = JSON.stringify({ schemaVersion: 2, manifests: null });

		const server = createServer((req, res) => {
			if (req.url === '/v2/org/pkg/manifests/index-ok') {
				res.writeHead(200, { 'Docker-Content-Digest': indexDigest });
				res.end(indexBody);
			} else if (req.url === '/v2/org/pkg/manifests/index-one-platform') {
				res.writeHead(200);
				res.end(singlePlatformIndexBody);
			} else if (req.url === `/v2/org/pkg/manifests/${childDigestAmd64}`) {
				res.writeHead(200, { 'Docker-Content-Digest': childDigestAmd64 });
				res.end(childBodyAmd64);
			} else if (req.url === `/v2/org/pkg/manifests/${childDigestArm64}`) {
				res.writeHead(200, { 'Docker-Content-Digest': childDigestArm64 });
				res.end(childBodyArm64);
			} else if (req.url === '/v2/org/pkg/manifests/index-tampered') {
				res.writeHead(200);
				res.end(tamperedIndexBody);
			} else if (req.url === `/v2/org/pkg/manifests/${tamperedChildDigest}`) {
				res.writeHead(200);
				res.end(childBodyAmd64);
			} else if (req.url === '/v2/org/pkg/manifests/null-config') {
				res.writeHead(200);
				res.end(nullConfigBody);
			} else if (req.url === '/v2/org/pkg/manifests/null-manifests') {
				res.writeHead(200);
				res.end(nullManifestsBody);
			} else {
				res.writeHead(404);
				res.end('not found');
			}
		});
		await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
		t.after(() => server.close());
		const base = `http://127.0.0.1:${server.address().port}`;

		const [okRes, missingPlatRes, tamperedRes, nullConfigRes, nullManifestsRes] = await Promise.all(
			[
				pythonPool.packer([
					'ghcr-inspect',
					'--repo',
					'org/pkg',
					'--tag',
					'index-ok',
					'--platforms',
					'linux/amd64,linux/arm64',
					'--registry-base',
					base,
					'--token-url',
					'',
				]),
				pythonPool.packer([
					'ghcr-inspect',
					'--repo',
					'org/pkg',
					'--tag',
					'index-one-platform',
					'--platforms',
					'linux/amd64,linux/arm64',
					'--registry-base',
					base,
					'--token-url',
					'',
				]),
				pythonPool.packer([
					'ghcr-inspect',
					'--repo',
					'org/pkg',
					'--tag',
					'index-tampered',
					'--registry-base',
					base,
					'--token-url',
					'',
				]),
				pythonPool.packer([
					'ghcr-inspect',
					'--repo',
					'org/pkg',
					'--tag',
					'null-config',
					'--registry-base',
					base,
					'--token-url',
					'',
				]),
				pythonPool.packer([
					'ghcr-inspect',
					'--repo',
					'org/pkg',
					'--tag',
					'null-manifests',
					'--registry-base',
					base,
					'--token-url',
					'',
				]),
			]
		);
		assert.equal(okRes.status, 0, okRes.stderr);
		assert.deepEqual(JSON.parse(okRes.stdout), {
			status: 'present',
			digest: indexDigest,
			configDigests: {
				'linux/amd64': cfgDigestAmd64,
				'linux/arm64': cfgDigestArm64,
			},
		});

		// Missing requested platform must fail closed.
		assert.equal(missingPlatRes.status, 1);
		assert.match(missingPlatRes.stderr, /do not match expected/);

		assert.equal(tamperedRes.status, 1);
		assert.match(tamperedRes.stderr, /disagrees with index digest/);

		for (const [res, pattern] of [
			[nullConfigRes, /invalid config\.digest/],
			[nullManifestsRes, /non-list manifests/],
		]) {
			assert.equal(res.status, 1);
			assert.match(res.stderr, pattern);
			assert.doesNotMatch(res.stderr, /Traceback/);
		}
	});

	test('pack-umbel-release.py ghcr-inspect honors 401 WWW-Authenticate Bearer challenge with --user and strips Authorization on cross-host redirects', async (t) => {
		const cfgDigest = `sha256:${'f'.repeat(64)}`;
		const manifestBody = JSON.stringify({ schemaVersion: 2, config: { digest: cfgDigest } });
		const manifestDigest = `sha256:${createHash('sha256').update(manifestBody).digest('hex')}`;
		let seenBasicAuth = '';
		let seenRedirectAuth = 'UNSET';

		const targetServer = createServer((req, res) => {
			seenRedirectAuth = req.headers.authorization ?? '';
			res.writeHead(200, { 'Docker-Content-Digest': manifestDigest });
			res.end(manifestBody);
		});
		await new Promise((resolveListen) => targetServer.listen(0, '127.0.0.1', resolveListen));
		t.after(() => targetServer.close());
		const targetPort = targetServer.address().port;

		const registryServer = createServer((req, res) => {
			if (req.url?.startsWith('/token-denied')) {
				res.writeHead(403, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ errors: [{ code: 'DENIED' }] }));
			} else if (req.url?.startsWith('/token')) {
				seenBasicAuth = req.headers.authorization ?? '';
				res.writeHead(200, { 'Content-Type': 'application/json' });
				res.end(JSON.stringify({ token: 'issued-bearer-token' }));
			} else if (req.url === '/v2/org/pkg/manifests/0.1.0-preview.0') {
				if (req.headers.authorization !== 'Bearer issued-bearer-token') {
					const regPort = registryServer.address().port;
					res.writeHead(401, {
						'WWW-Authenticate': `Bearer realm="http://127.0.0.1:${regPort}/token",service="ghcr.io",scope="repository:org/pkg:pull"`,
					});
					res.end('unauthorized');
					return;
				}
				// Redirect to another host:port (localhost vs 127.0.0.1) to prove Authorization is stripped.
				res.writeHead(302, { Location: `http://localhost:${targetPort}/redirected-manifest` });
				res.end();
			} else if (req.url === '/v2/org/pkg/manifests/denied-token') {
				const regPort = registryServer.address().port;
				res.writeHead(401, {
					'WWW-Authenticate': `Bearer realm="http://127.0.0.1:${regPort}/token-denied",service="ghcr.io",scope="repository:org/pkg:pull"`,
				});
				res.end('unauthorized');
			} else {
				res.writeHead(404);
				res.end('not found');
			}
		});
		await new Promise((resolveListen) => registryServer.listen(0, '127.0.0.1', resolveListen));
		t.after(() => registryServer.close());
		const regBase = `http://127.0.0.1:${registryServer.address().port}`;

		const [res, deniedRes] = await Promise.all([
			pythonPool.packer(
				[
					'ghcr-inspect',
					'--repo',
					'org/pkg',
					'--tag',
					'0.1.0-preview.0',
					'--registry-base',
					regBase,
					'--user',
					'octocat',
					'--token-env',
					'TEST_GHCR_TOKEN',
				],
				{ env: { TEST_GHCR_TOKEN: 'secret-token' } }
			),
			// HTTP 403 from the token endpoint must fail closed with a clear diagnostic.
			pythonPool.packer(
				[
					'ghcr-inspect',
					'--repo',
					'org/pkg',
					'--tag',
					'denied-token',
					'--registry-base',
					regBase,
					'--user',
					'octocat',
					'--token-env',
					'TEST_GHCR_TOKEN',
				],
				{ env: { TEST_GHCR_TOKEN: 'secret-token' } }
			),
		]);
		assert.equal(res.status, 0, res.stderr);
		assert.deepEqual(JSON.parse(res.stdout), {
			status: 'present',
			digest: manifestDigest,
			configDigest: cfgDigest,
		});
		assert.equal(seenBasicAuth, `Basic ${Buffer.from('octocat:secret-token').toString('base64')}`);
		assert.equal(seenRedirectAuth, '', 'Authorization must be stripped on cross-host redirect');

		assert.equal(deniedRes.status, 1);
		assert.match(deniedRes.stderr, /HTTP 403 \(fail closed/);
	});
});

test('umbel-release-build.yml docker inspect avoids pipe-to-heredoc stdin clash', () => {
	const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
	assert.doesNotMatch(build, /\|\s*python3?\s+-\s+<<'PY'/);
	assert.match(build, /docker inspect "\$IMAGE_REF" > "\$inspect_file"/);
});

test('Umbel release workflows avoid Bash 3.2 empty-array nounset expansions', () => {
	const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
	const publish = readFileSync('.github/workflows/publish-umbel.yml', 'utf8');
	assert.doesNotMatch(build, /\bSTAGE_ARGS=\(\)/);
	assert.doesNotMatch(publish, /\bSIZE_ARGS=\(\)/);
	// Reject any empty array declaration (`FOO=()`) that is later expanded as `"${FOO[@]}"` without
	// an unconditional append before expansion (Bash 3.2 treats empty array expansion under `set -u`
	// as an unbound variable).
	for (const [label, text] of [
		['umbel-release-build.yml', build],
		['publish-umbel.yml', publish],
	]) {
		for (const m of text.matchAll(/\b([A-Z0-9_]+)=\(\)/g)) {
			const name = m[1];
			// RELEASE_ASSETS=() in publish-umbel.yml is unconditionally appended with "$SUMS" before use.
			if (name === 'RELEASE_ASSETS') {
				assert.match(text, /RELEASE_ASSETS\+=\("\$SUMS"\)/);
				continue;
			}
			assert.fail(`${label} declares empty array ${name}=() which breaks Bash 3.2 nounset`);
		}
	}
	// Extract and execute the PACK_ARGS and NOTES_ARGS construction blocks with optional flags absent,
	// asserting both arrays are non-empty when expanded under `set -euo pipefail`.
	const bash = bashCommand();
	const packBlockMatch = build.match(
		/( {10}PACK_ARGS=\([\s\S]*?if \[ -n "\$OCI_ARCH" \]; then[\s\S]*?fi)/
	);
	assert.ok(packBlockMatch, 'PACK_ARGS block must exist in umbel-release-build.yml');
	const packSnippet = packBlockMatch[1].replace(/^ {10}/gm, '');
	const packRes = run(bash, [
		'-euo',
		'pipefail',
		'-c',
		[
			'TARGET=universal-apple-darwin',
			'BIN_PATH=/tmp/fp',
			'HOOK_PATH=/tmp/hook',
			'VERSION=0.1.0-preview.0',
			'ARTIFACT_DIR=/tmp/out',
			'SOURCE_DATE_EPOCH=1700000000',
			'OCI_ARCH=""',
			'DOCKER_CTX=/tmp/ctx',
			packSnippet,
			'test "${#PACK_ARGS[@]}" -gt 0',
			'printf "%s\\n" "${PACK_ARGS[@]}"',
		].join('\n'),
	]);
	assert.equal(packRes.status, 0, packRes.stderr);
	assert.doesNotMatch(packRes.stdout, /--stage-docker/);

	const notesBlockMatch = publish.match(
		/( {10}NOTES_ARGS=\([\s\S]*?if \[ -f "\$SIZES_FILE" \]; then[\s\S]*?fi)/
	);
	assert.ok(notesBlockMatch, 'NOTES_ARGS block must exist in publish-umbel.yml');
	const notesSnippet = notesBlockMatch[1].replace(/^ {10}/gm, '');
	const notesRes = run(bash, [
		'-euo',
		'pipefail',
		'-c',
		[
			'VERSION=0.1.0-preview.0',
			'COMMIT=0000000000000000000000000000000000000000',
			'SUMS=/tmp/SHA256SUMS',
			'IMAGE_DIGEST=sha256:0000000000000000000000000000000000000000000000000000000000000000',
			'NOTES_FILE=/tmp/notes.md',
			'SIZES_FILE=/nonexistent/sizes.json',
			notesSnippet,
			'test "${#NOTES_ARGS[@]}" -gt 0',
			'printf "%s\\n" "${NOTES_ARGS[@]}"',
		].join('\n'),
	]);
	assert.equal(notesRes.status, 0, notesRes.stderr);
	assert.doesNotMatch(notesRes.stdout, /--sizes/);
});

test('publish-umbel.yml logs into GHCR via docker login before branching so attest and skopeo share credentials', () => {
	const publish = readFileSync('.github/workflows/publish-umbel.yml', 'utf8');
	assert.match(publish, /docker login ghcr\.io -u "\$GITHUB_ACTOR" --password-stdin/);
	assert.match(publish, /--authfile "\$HOME\/\.docker\/config\.json"/);
	assert.ok(
		publish.indexOf('docker login ghcr.io') < publish.indexOf('if [ "$STATUS" = "present" ]'),
		'docker login ghcr.io must run before the present/absent branch'
	);
});

test('publish-umbel.yml enforces preserved ociIndexDigest on push and retry', async (t) => {
	const publish = readFileSync('.github/workflows/publish-umbel.yml', 'utf8');
	assert.match(publish, /skopeo copy --all --preserve-digests/);
	assert.match(publish, /LOCAL_INDEX_DIGEST/);
	assert.match(publish, /ociIndexDigest/);
	assert.match(publish, /"\$IMAGE_DIGEST" != "\$LOCAL_INDEX_DIGEST"/);

	// Extract the exact GHCR push/retry step script from publish-umbel.yml and execute both
	// branches (`present` retry and `absent` push+readback) across all mismatch combinations.
	const stepMatch = publish.match(
		/- name: Push immutable two-platform OCI index tag to GHCR \(fail-closed retry\)[\s\S]*?\n {8}run: \|\n([\s\S]*?)\n\n {6}- name:/
	);
	assert.ok(stepMatch, 'Push immutable two-platform OCI index step must exist');
	const stepScript = stepMatch[1].replace(/^ {10}/gm, '');

	const dir = mkdtempSync(join(tmpdir(), 'afd-publish-ghcr-step-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fakeBin = join(dir, 'bin');
	const fakeRepo = join(dir, 'repo');
	mkdirSync(fakeBin, { recursive: true });
	mkdirSync(join(fakeRepo, 'scripts'), { recursive: true });

	const expectedIndex = `sha256:${'a'.repeat(64)}`;
	const otherIndex = `sha256:${'b'.repeat(64)}`;
	const expectedConfigs = {
		'linux/amd64': `sha256:${'1'.repeat(64)}`,
		'linux/arm64': `sha256:${'2'.repeat(64)}`,
	};
	const otherConfigs = {
		'linux/amd64': `sha256:${'1'.repeat(64)}`,
		'linux/arm64': `sha256:${'9'.repeat(64)}`,
	};

	const bash = bashCommand();
	const pyExeRes = await pythonPool.exec('import sys; print(sys.executable)');
	assert.equal(pyExeRes.status, 0, pyExeRes.stderr);
	const pyExe = pyExeRes.stdout.trim();
	const loginLogFile = join(dir, 'login-calls.log');
	const fakeHome = join(dir, 'home');
	mkdirSync(fakeHome, { recursive: true });
	const writeStub = (name, body) => {
		const p = join(fakeBin, name);
		writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	};
	writeStub('docker', 'echo "docker $*" >> "$STUB_LOG" && cat >/dev/null');
	// The shell shares stdin with the stub. After login, even one byte left unread is a failure.
	const login = await runAsync(
		bash,
		['-c', './docker login ghcr.io -u octocat --password-stdin && ! read -r -n 1'],
		{
			cwd: fakeBin,
			env: { ...process.env, STUB_LOG: loginLogFile },
			input: 'synthetic\ninput\n',
		}
	);
	assert.equal(login.status, 0, 'Fake docker login must consume stdin through EOF');

	writeStub('skopeo', 'echo "skopeo $*" >> "$STUB_LOG"');
	writeStub('tar', 'echo "tar $*" >> "$STUB_LOG"');
	writeStub('python3', 'exec "$STUB_PYTHON" "$@"');
	writeFileSync(
		join(fakeRepo, 'scripts', 'pack-umbel-release.py'),
		[
			'import json, os, pathlib, sys',
			'state = pathlib.Path(os.environ["STUB_STATE"])',
			'queue = json.loads(state.read_text(encoding="utf-8"))',
			'resp = queue.pop(0)',
			'state.write_text(json.dumps(queue), encoding="utf-8")',
			'print(json.dumps(resp))',
		].join('\n')
	);

	// Strip case variants of PATH (e.g. Windows `Path`) so the child sees one PATH entry.
	const baseEnv = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path')
	);
	const existingPath = process.env.PATH ?? '';
	// Git for Windows's bin\bash.exe prepends /usr/bin before inherited PATH, which would shadow
	// fakeBin/tar with /usr/bin/tar; convert STUB_BIN with cygpath and fail closed if that fails.
	const scriptBody =
		process.platform === 'win32'
			? `stub_bin="$(cygpath -u "$STUB_BIN")" && [ -n "$stub_bin" ] || { echo "cygpath could not convert STUB_BIN on win32" >&2; exit 97; }\nPATH="$stub_bin:$PATH"\nexport PATH\n${stepScript}`
			: stepScript;

	let scenarioIdx = 0;
	const runScenario = async (responses) => {
		const scenarioDir = join(dir, `scenario-${scenarioIdx++}`);
		const runnerTemp = join(scenarioDir, 'runner-temp');
		mkdirSync(join(runnerTemp, 'umbel-receipt'), { recursive: true });
		mkdirSync(join(runnerTemp, 'umbel-dist'), { recursive: true });
		writeFileSync(
			join(runnerTemp, 'umbel-receipt', 'native-umbel-receipt.json'),
			JSON.stringify({
				ociIndexDigest: expectedIndex,
				ociConfigDigests: expectedConfigs,
			})
		);
		writeFileSync(join(runnerTemp, 'umbel-dist', 'index.oci.tar'), '');
		const statePath = join(scenarioDir, 'state.json');
		const ghOut = join(scenarioDir, 'github-output.txt');
		const logFile = join(scenarioDir, 'calls.log');
		writeFileSync(statePath, JSON.stringify(responses));
		writeFileSync(ghOut, '');
		writeFileSync(logFile, '');
		const res = await runAsync(bash, ['-c', scriptBody], {
			cwd: fakeRepo,
			env: {
				...baseEnv,
				HOME: fakeHome,
				PATH: [fakeBin, existingPath].filter(Boolean).join(delimiter),
				STUB_BIN: fakeBin,
				STUB_LOG: logFile,
				STUB_PYTHON: pyExe,
				RUNNER_TEMP: runnerTemp,
				GITHUB_OUTPUT: ghOut,
				GH_TOKEN: 'test-token',
				GITHUB_ACTOR: 'octocat',
				VERSION: '0.1.0-preview.0',
				OCI_INDEX_TAR_NAME: 'index.oci.tar',
				STUB_STATE: statePath,
			},
		});
		return {
			res,
			ghOut: readFileSync(ghOut, 'utf8'),
			calls: readFileSync(logFile, 'utf8'),
		};
	};

	const [
		presentOk,
		presentBadIndex,
		presentBadConfigs,
		absentOk,
		absentBadIndex,
		absentBadConfigs,
	] = await Promise.all([
		// 1. Retry (`present`): exact match passes, differing index fails, differing configs fails.
		runScenario([{ status: 'present', digest: expectedIndex, configDigests: expectedConfigs }]),
		runScenario([{ status: 'present', digest: otherIndex, configDigests: expectedConfigs }]),
		runScenario([{ status: 'present', digest: expectedIndex, configDigests: otherConfigs }]),
		// 2. Initial push (`absent`): exact readback passes, differing index fails, differing configs fails.
		runScenario([
			{ status: 'absent' },
			{ status: 'present', digest: expectedIndex, configDigests: expectedConfigs },
		]),
		runScenario([
			{ status: 'absent' },
			{ status: 'present', digest: otherIndex, configDigests: expectedConfigs },
		]),
		runScenario([
			{ status: 'absent' },
			{ status: 'present', digest: expectedIndex, configDigests: otherConfigs },
		]),
	]);

	assert.equal(presentOk.res.status, 0, presentOk.res.stderr);
	assert.match(presentOk.ghOut, new RegExp(`^digest=${expectedIndex}$`, 'm'));
	assert.match(presentOk.calls, /^docker login ghcr\.io -u octocat --password-stdin$/m);

	assert.notEqual(presentBadIndex.res.status, 0, 'Retry with differing index digest must fail');
	assert.match(presentBadIndex.res.stdout, /refusing to overwrite/);

	assert.notEqual(presentBadConfigs.res.status, 0, 'Retry with differing config map must fail');
	assert.match(presentBadConfigs.res.stdout, /refusing to overwrite/);

	assert.equal(absentOk.res.status, 0, absentOk.res.stderr);
	assert.match(absentOk.ghOut, new RegExp(`^digest=${expectedIndex}$`, 'm'));
	assert.match(absentOk.calls, /^tar -xf /m);
	assert.match(
		absentOk.calls,
		/skopeo copy --all --preserve-digests --authfile .*\.docker\/config\.json/
	);

	assert.notEqual(
		absentBadIndex.res.status,
		0,
		'Post-push readback with differing index digest must fail'
	);
	assert.match(absentBadIndex.res.stdout, /readback after push failed/);

	assert.notEqual(
		absentBadConfigs.res.status,
		0,
		'Post-push readback with differing config map must fail'
	);
	assert.match(absentBadConfigs.res.stdout, /readback after push failed/);
});

test('umbel-release-build.yml checks exact --version line with terminating newline', () => {
	const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
	assert.match(build, /umbel-first-party \{version\}\\n/);
	assert.match(build, /umbel-hook \{version\}\\n/);
	assert.doesNotMatch(build, /--version"\]\)\.strip\(\)/);
});

describe('umbel native smoke contracts', { concurrency: TEST_CONCURRENCY }, () => {
	test('umbel-release-build.yml native smoke --version check rejects bare CR and extra output', async (t) => {
		const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
		const snippetMatch = build.match(
			/( {14}def run_cmd\(argv, \*, cwd=None\):[\s\S]*?)(?=\n\n {14}# 3\. Workspace init)/
		);
		assert.ok(snippetMatch, 'Native smoke --version snippet must exist');
		const snippet = snippetMatch[1].replace(/^ {14}/gm, '');

		const dir = mkdtempSync(join(tmpdir(), 'afd-smoke-version-bytes-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		let caseIdx = 0;
		const checkEmission = (fpBytesHex, hookBytesHex) => {
			const caseDir = join(dir, `case-${caseIdx++}`);
			mkdirSync(caseDir, { recursive: true });
			const makeEmitter = (name, hex) => {
				const scriptPath = join(caseDir, `${name}.mjs`);
				writeFileSync(
					scriptPath,
					`import { writeSync } from 'node:fs';\nwriteSync(1, Buffer.from(${JSON.stringify(hex)}, 'hex'));\n`
				);
				if (process.platform === 'win32') {
					const launcherPath = join(caseDir, `${name}.cmd`);
					const quoteCmd = (value) => `"${value.replace(/%/g, '%%')}"`;
					writeFileSync(
						launcherPath,
						`@${quoteCmd(process.execPath)} ${quoteCmd(scriptPath)} %*\r\n`
					);
					return launcherPath;
				}
				const launcherPath = join(caseDir, name);
				const quoteSh = (value) => `'${value.replace(/'/g, "'\\''")}'`;
				writeFileSync(
					launcherPath,
					`#!/bin/sh\nexec ${quoteSh(process.execPath)} ${quoteSh(scriptPath)} "$@"\n`,
					{ mode: 0o755 }
				);
				return launcherPath;
			};
			const fpBin = makeEmitter('umbel-first-party', fpBytesHex);
			const hookBin = makeEmitter('umbel-hook', hookBytesHex);
			const driver = [
				'import pathlib, subprocess',
				`first_party = pathlib.Path(${JSON.stringify(fpBin)})`,
				`hook_bin = pathlib.Path(${JSON.stringify(hookBin)})`,
				'version = "0.1.0-preview.0"',
				snippet,
			].join('\n');
			return pythonPool.exec(driver);
		};

		const formatResult = (label, result) =>
			`${label} (status ${result.status})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;

		const hexOf = (str) => Buffer.from(str, 'utf8').toString('hex');
		// LF and CRLF must pass.
		const passCases = [
			['LF --version must pass', '\n'],
			['CRLF --version must pass', '\r\n'],
		];
		// Bare CR, missing newline, and trailing extra newline must fail for the version check itself.
		const failCases = [
			[
				'Bare CR on umbel-first-party --version must fail',
				'umbel-first-party 0.1.0-preview.0\r',
				'umbel-hook 0.1.0-preview.0\n',
				/AssertionError: Unexpected first-party --version: b'umbel-first-party 0\.1\.0-preview\.0\\r'/,
			],
			[
				'Bare CR on umbel-hook --version must fail',
				'umbel-first-party 0.1.0-preview.0\n',
				'umbel-hook 0.1.0-preview.0\r',
				/AssertionError: Unexpected hook --version: b'umbel-hook 0\.1\.0-preview\.0\\r'/,
			],
			[
				'Missing newline on umbel-first-party --version must fail',
				'umbel-first-party 0.1.0-preview.0',
				'umbel-hook 0.1.0-preview.0\n',
				/AssertionError: Unexpected first-party --version: b'umbel-first-party 0\.1\.0-preview\.0'/,
			],
			[
				'Missing newline on umbel-hook --version must fail',
				'umbel-first-party 0.1.0-preview.0\n',
				'umbel-hook 0.1.0-preview.0',
				/AssertionError: Unexpected hook --version: b'umbel-hook 0\.1\.0-preview\.0'/,
			],
			[
				'Extra blank line on umbel-first-party --version must fail',
				'umbel-first-party 0.1.0-preview.0\n\n',
				'umbel-hook 0.1.0-preview.0\n',
				/AssertionError: Unexpected first-party --version: b'umbel-first-party 0\.1\.0-preview\.0\\n\\n'/,
			],
			[
				'Extra blank line on umbel-hook --version must fail',
				'umbel-first-party 0.1.0-preview.0\n',
				'umbel-hook 0.1.0-preview.0\n\n',
				/AssertionError: Unexpected hook --version: b'umbel-hook 0\.1\.0-preview\.0\\n\\n'/,
			],
		];

		const [passResults, failResults] = await Promise.all([
			Promise.all(
				passCases.map(async ([label, eol]) => [
					label,
					await checkEmission(
						hexOf(`umbel-first-party 0.1.0-preview.0${eol}`),
						hexOf(`umbel-hook 0.1.0-preview.0${eol}`)
					),
				])
			),
			Promise.all(
				failCases.map(async ([label, fpOut, hookOut, expectedError]) => [
					label,
					expectedError,
					await checkEmission(hexOf(fpOut), hexOf(hookOut)),
				])
			),
		]);
		for (const [label, result] of passResults) {
			assert.equal(result.status, 0, formatResult(label, result));
		}
		for (const [label, expectedError, result] of failResults) {
			assert.notEqual(result.status, 0, formatResult(label, result));
			assert.match(result.stderr, expectedError, formatResult(label, result));
		}
	});

	test('umbel-release-build.yml native smoke outlives a refused Windows cleanup, never a failed check', async (t) => {
		const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
		const step = build.split('- name: Native smoke test (')[1];
		const script = step.match(/<<'PY'\n([\s\S]*?)\n {10}PY\n/)[1].replace(/^ {10}/gm, '');
		const dir = mkdtempSync(join(tmpdir(), 'afd-smoke-cleanup-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		// Stand-ins for the binaries, the file lock and the clock; everything else is the real script.
		// Runs in isolated subprocesses because this prelude monkey-patches stdlib modules.
		const prelude = `
import hashlib, json, os, pathlib, subprocess, tempfile, time, zipfile
work = pathlib.Path(os.environ["RUNNER_TEMP"])
tempfile.tempdir = str(work)
stem = f"umbel-{os.environ['VERSION']}-{os.environ['TARGET']}"
for folder in ("umbel-dist", "hello-component", "umbel-smoke-metrics"):
    (work / folder).mkdir()
archive = work / "umbel-dist" / f"{stem}.zip"
with zipfile.ZipFile(archive, "w") as zf:
    for name in ("umbel-first-party.exe", "umbel-hook.exe", "LICENSE", "README.md"):
        zf.writestr(f"{stem}/{name}", "")
sha = hashlib.sha256(archive.read_bytes()).hexdigest()
(work / "umbel-dist" / f"{archive.name}.sha256").write_bytes(f"{sha}  {archive.name}\\n".encode())

def fake_run(argv, **kwargs):
    if "--version" in argv:
        out = f"{pathlib.Path(argv[0]).stem} {os.environ['VERSION']}\\n".encode()
    elif "init" in argv:
        pathlib.Path(argv[-1]).mkdir()
        (pathlib.Path(argv[-1]) / "umbel.toml").write_text("")
        out = ""
    elif "doctor" in argv:
        out = json.dumps({"success": True, "data": {"healthy": os.environ["HEALTHY"] == "yes"}})
    else:
        out = json.dumps({"success": True, "data": {"greeting": "Hello, Smoke!"}})
    return subprocess.CompletedProcess(argv, 0, out, "")

slept = 0
locked_seconds = float(os.environ["LOCKED_SECONDS"])
real_cleanup = tempfile.TemporaryDirectory.cleanup
def locked_cleanup(self):
    if slept < locked_seconds:
        raise PermissionError(13, "synthetic file lock", self.name)
    real_cleanup(self)

def fake_sleep(seconds):
    global slept
    slept += seconds
    assert slept <= 10, "cleanup must give up within seconds"

subprocess.run, time.sleep = fake_run, fake_sleep
tempfile.TemporaryDirectory.cleanup = locked_cleanup
`;
		const smoke = async (
			label,
			{ target = 'x86_64-pc-windows-msvc', healthy = 'yes', lockedSeconds }
		) => {
			const work = join(dir, label);
			mkdirSync(work);
			const result = await runAsync(python3().file, [...python3().args, '-c', prelude + script], {
				env: {
					...process.env,
					RUNNER_TEMP: work,
					TARGET: target,
					SMOKE_RUNNER: 'synthetic',
					ARCHIVE_FORMAT: 'zip',
					EXE_SUFFIX: '.exe',
					VERSION: '0.1.0-preview.0',
					HEALTHY: healthy,
					LOCKED_SECONDS: String(lockedSeconds),
				},
			});
			const left = readdirSync(work).filter((name) => /^umbel-smoke-(?!metrics$)/.test(name));
			return { ...result, left: left.length };
		};

		const [persistent, brief, failedZero, failedLocked, linux] = await Promise.all([
			smoke('persistent', { lockedSeconds: 1_000 }),
			smoke('brief', { lockedSeconds: 3 }),
			smoke('failed-check-0', { healthy: 'no', lockedSeconds: 0 }),
			smoke('failed-check-1000', { healthy: 'no', lockedSeconds: 1_000 }),
			smoke('linux', { target: 'x86_64-unknown-linux-gnu', lockedSeconds: 1_000 }),
		]);

		assert.equal(persistent.status, 0, persistent.stderr);
		assert.match(persistent.stdout, /Native smoke passed/);
		assert.match(persistent.stdout, /^::warning::.*synthetic file lock/m);

		assert.equal(brief.status, 0, brief.stderr);
		assert.doesNotMatch(brief.stdout, /::warning::/);
		assert.equal(brief.left, 0, 'a lock that clears must leave no folder behind');

		for (const failed of [failedZero, failedLocked]) {
			assert.equal(failed.status, 1, failed.stdout);
			assert.match(failed.stderr.trimEnd().split('\n').at(-1), /workspace doctor unhealthy/);
			assert.doesNotMatch(failed.stderr, /synthetic file lock/);
		}

		assert.equal(linux.status, 1, 'only Windows tolerates a refused cleanup');
		assert.match(linux.stderr, /synthetic file lock/);
	});
});

test('umbel-release-build.yml matrix build and smoke invoke python instead of python3', () => {
	const build = readFileSync('.github/workflows/umbel-release-build.yml', 'utf8');
	const matrixBuildBlock = build.split(/\n {2}smoke:\n/)[0].split(/\n {2}build:\n/)[1];
	const matrixSmokeBlock = build.split(/\n {2}assemble:\n/)[0].split(/\n {2}smoke:\n/)[1];
	assert.ok(matrixBuildBlock && matrixSmokeBlock, 'build and smoke jobs must exist');
	assert.doesNotMatch(matrixBuildBlock, /\bpython3\b/);
	assert.doesNotMatch(matrixSmokeBlock, /\bpython3\b/);
});

describe('umbel desktop bundles and targets', { concurrency: TEST_CONCURRENCY }, () => {
	test('pack-umbel-release.py pack derives archive members from umbel-targets.json', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-pack-members-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const realTargets = JSON.parse(readFileSync('scripts/release/umbel-targets.json', 'utf8'));
		const licenseBytes = readFileSync('LICENSE');

		const rootExtraFile = join(dir, 'extra-file');
		mkdirSync(join(rootExtraFile, 'scripts/release'), { recursive: true });
		writeFileSync(join(rootExtraFile, 'LICENSE'), licenseBytes);
		const extraFileTargets = structuredClone(realTargets);
		extraFileTargets.files.push('NOTICE.txt');
		writeFileSync(
			join(rootExtraFile, 'scripts/release/umbel-targets.json'),
			JSON.stringify(extraFileTargets, null, 2)
		);
		const fpBin = join(dir, 'umbel-first-party');
		const hookBin = join(dir, 'umbel-hook');
		writeFileSync(fpBin, fakeElf(62, 'fp'));
		writeFileSync(hookBin, fakeElf(62, 'hook'));

		const badPack = await pythonPool.packer([
			'pack',
			'--root',
			rootExtraFile,
			'--target',
			'x86_64-unknown-linux-gnu',
			'--binary',
			fpBin,
			'--hook-binary',
			hookBin,
			'--version',
			'0.1.0-preview.0',
			'--output-dir',
			join(dir, 'out-extra-file'),
		]);
		assert.equal(badPack.status, 1);
		assert.match(
			badPack.stderr,
			/Unsupported file declared in scripts\/release\/umbel-targets\.json/
		);
	});

	test('umbel_targets.py requires image.binary to be listed in binaries', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-targets-imgbin-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const realTargets = JSON.parse(readFileSync('scripts/release/umbel-targets.json', 'utf8'));
		const rootBadImageBin = join(dir, 'bad-image-binary');
		mkdirSync(join(rootBadImageBin, 'scripts/release'), { recursive: true });
		const badImgTargets = structuredClone(realTargets);
		badImgTargets.image.binary = 'not-in-binaries';
		writeFileSync(
			join(rootBadImageBin, 'scripts/release/umbel-targets.json'),
			JSON.stringify(badImgTargets, null, 2)
		);

		const badMatrix = await pythonPool.packer(['matrix', '--root', rootBadImageBin]);
		assert.equal(badMatrix.status, 1);
		assert.match(badMatrix.stderr, /image\.binary .* must be listed in binaries/);
	});

	async function createDesktopBundleFixture(dir, { version = '0.1.0', macFp, macHook } = {}) {
		const winRepo = join(dir, 'win-repo');
		mkdirSync(join(winRepo, 'scripts/release'), { recursive: true });
		mkdirSync(join(winRepo, 'endpoints/umbel/first-party/tests/fixtures'), { recursive: true });
		writeFileSync(join(winRepo, 'LICENSE'), readFileSync('LICENSE'));
		writeFileSync(
			join(winRepo, 'endpoints/umbel/first-party/tests/fixtures/mcpb-manifest-v0.3.schema.json'),
			readFileSync('endpoints/umbel/first-party/tests/fixtures/mcpb-manifest-v0.3.schema.json')
		);
		const targetsWithWin = JSON.parse(readFileSync('scripts/release/umbel-targets.json', 'utf8'));
		for (const entry of targetsWithWin.targets) {
			if (entry.target === 'x86_64-pc-windows-msvc') entry.enabled = true;
		}
		writeFileSync(
			join(winRepo, 'scripts/release/umbel-targets.json'),
			JSON.stringify(targetsWithWin, null, 2)
		);

		const winArchives = join(dir, 'win-archives');
		const winBundleOut = join(dir, 'win-bundle');
		const macFpPath = macFp ?? join(dir, 'mac-fp');
		const macHookPath = macHook ?? join(dir, 'mac-hook');
		if (!macFp) writeFileSync(macFpPath, fakeMachOUniversal());
		if (!macHook) writeFileSync(macHookPath, fakeMachOUniversal());
		const winPeBytes = fakePe32Plus();
		const winFp = join(dir, 'win-fp.exe');
		const winHook = join(dir, 'win-hook.exe');
		writeFileSync(winFp, winPeBytes);
		writeFileSync(winHook, winPeBytes);

		const packResults = await Promise.all(
			[
				['universal-apple-darwin', macFpPath, macHookPath],
				['x86_64-pc-windows-msvc', winFp, winHook],
			].map(([target, fp, hk]) =>
				pythonPool.packer([
					'pack',
					'--root',
					winRepo,
					'--target',
					target,
					'--binary',
					fp,
					'--hook-binary',
					hk,
					'--version',
					version,
					'--output-dir',
					winArchives,
					'--source-date-epoch',
					'1700000000',
				])
			)
		);
		for (const res of packResults) {
			assert.equal(res.status, 0, res.stderr);
		}

		const builtWinBundle = await pythonPool.packer([
			'bundle',
			'--root',
			winRepo,
			'--version',
			version,
			'--input-dir',
			winArchives,
			'--output-dir',
			winBundleOut,
			'--source-date-epoch',
			'1700000000',
		]);
		assert.equal(builtWinBundle.status, 0, builtWinBundle.stderr);

		return {
			winRepo,
			winArchives,
			winBundleOut,
			builtWinBundle,
			bundlePath: join(winBundleOut, `umbel-${version}.mcpb`),
			winPeBytes,
		};
	}

	test('pack-umbel-release.py builds and inspects desktop .mcpb bundles, enforces non-prerelease latest/registry gates, and renders stable release notes', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-p7-step8b-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		// 1. should-advance-latest & 2. check-server-json on current repo.
		const [preRejected, firstStable, olderStable, newerStable, serverDry, serverStrictPre] =
			await Promise.all([
				pythonPool.packer(['should-advance-latest', '--version', '0.1.0-preview.2']),
				pythonPool.packer(['should-advance-latest', '--version', '0.1.0'], {
					input: '0.1.0-preview.0\n0.1.0-preview.5\n',
				}),
				pythonPool.packer(['should-advance-latest', '--version', '0.1.0'], {
					input: '0.1.0-preview.0\n0.2.0\n',
				}),
				pythonPool.packer(['should-advance-latest', '--version', '0.2.0'], {
					input: '0.1.0\n0.1.1\n',
				}),
				pythonPool.packer(['check-server-json', '--root', '.', '--dry-run']),
				pythonPool.packer(['check-server-json', '--root', '.', '--require-non-prerelease']),
			]);
		assert.equal(preRejected.status, 1);
		assert.match(preRejected.stderr, /non-prerelease SemVer/);

		assert.equal(firstStable.status, 0, firstStable.stderr);
		assert.equal(firstStable.stdout.trim(), 'true');

		assert.equal(olderStable.status, 0, olderStable.stderr);
		assert.equal(olderStable.stdout.trim(), 'false');

		assert.equal(newerStable.status, 0, newerStable.stderr);
		assert.equal(newerStable.stdout.trim(), 'true');

		assert.equal(serverDry.status, 0, serverDry.stderr);
		const serverSummary = JSON.parse(serverDry.stdout);
		assert.equal(serverSummary.name, 'io.github.lushly-dev/umbel');
		assert.equal(serverSummary.eligibleForRegistry, false);
		assert.equal(serverSummary.dryRun, true);

		assert.equal(serverStrictPre.status, 1);
		assert.match(serverStrictPre.stderr, /prerelease/);

		// 3. Keep the macOS-only fallback covered with Windows explicitly disabled.
		const macRepo = join(dir, 'mac-repo');
		mkdirSync(join(macRepo, 'scripts/release'), { recursive: true });
		mkdirSync(join(macRepo, 'endpoints/umbel/first-party/tests/fixtures'), { recursive: true });
		writeFileSync(join(macRepo, 'LICENSE'), readFileSync('LICENSE'));
		writeFileSync(
			join(macRepo, 'endpoints/umbel/first-party/tests/fixtures/mcpb-manifest-v0.3.schema.json'),
			readFileSync('endpoints/umbel/first-party/tests/fixtures/mcpb-manifest-v0.3.schema.json')
		);
		const macTargets = JSON.parse(readFileSync('scripts/release/umbel-targets.json', 'utf8'));
		for (const entry of macTargets.targets) {
			if (entry.target === 'x86_64-pc-windows-msvc') entry.enabled = false;
		}
		writeFileSync(
			join(macRepo, 'scripts/release/umbel-targets.json'),
			JSON.stringify(macTargets, null, 2)
		);

		const archivesDir = join(dir, 'archives');
		const bundleOut = join(dir, 'bundle');
		const macFp = join(dir, 'mac-fp');
		const macHook = join(dir, 'mac-hook');
		writeFileSync(macFp, fakeMachOUniversal());
		writeFileSync(macHook, fakeMachOUniversal());

		const packedMac = await pythonPool.packer([
			'pack',
			'--root',
			macRepo,
			'--target',
			'universal-apple-darwin',
			'--binary',
			macFp,
			'--hook-binary',
			macHook,
			'--version',
			'0.1.0-preview.0',
			'--output-dir',
			archivesDir,
			'--source-date-epoch',
			'1700000000',
		]);
		assert.equal(packedMac.status, 0, packedMac.stderr);

		const builtBundle = await pythonPool.packer([
			'bundle',
			'--root',
			macRepo,
			'--version',
			'0.1.0-preview.0',
			'--input-dir',
			archivesDir,
			'--output-dir',
			bundleOut,
			'--source-date-epoch',
			'1700000000',
		]);
		assert.equal(builtBundle.status, 0, builtBundle.stderr);
		assert.match(builtBundle.stdout, /^bundle=umbel-0\.1\.0-preview\.0\.mcpb$/m);
		assert.match(builtBundle.stdout, /^platforms=darwin$/m);

		const bundlePath = join(bundleOut, 'umbel-0.1.0-preview.0.mcpb');
		const badBundle = join(dir, 'umbel-0.1.0-preview.0.mcpb');

		// Negative case: Draft-07 schema violation in server.json (isRequired: "yes") fails closed.
		const badServerRepo = join(dir, 'bad-server-repo');
		mkdirSync(join(badServerRepo, 'endpoints/umbel/first-party/tests/fixtures'), {
			recursive: true,
		});
		mkdirSync(join(badServerRepo, 'scripts/release'), { recursive: true });
		writeFileSync(
			join(badServerRepo, 'endpoints/umbel/first-party/Cargo.toml'),
			readFileSync('endpoints/umbel/first-party/Cargo.toml')
		);
		writeFileSync(
			join(badServerRepo, 'endpoints/umbel/first-party/Containerfile'),
			readFileSync('endpoints/umbel/first-party/Containerfile')
		);
		writeFileSync(
			join(
				badServerRepo,
				'endpoints/umbel/first-party/tests/fixtures/server.schema.2025-12-11.json'
			),
			readFileSync('endpoints/umbel/first-party/tests/fixtures/server.schema.2025-12-11.json')
		);
		writeFileSync(
			join(badServerRepo, 'scripts/release/inventory.json'),
			readFileSync('scripts/release/inventory.json')
		);
		writeFileSync(
			join(badServerRepo, 'scripts/release/umbel-targets.json'),
			readFileSync('scripts/release/umbel-targets.json')
		);
		const badServerJson = JSON.parse(
			readFileSync('endpoints/umbel/first-party/server.json', 'utf8')
		);
		badServerJson.packages[0].runtimeArguments[0].isRequired = 'yes';
		writeFileSync(
			join(badServerRepo, 'endpoints/umbel/first-party/server.json'),
			JSON.stringify(badServerJson, null, 2)
		);

		const enabledTargets = JSON.parse(
			readFileSync('scripts/release/umbel-targets.json', 'utf8')
		).targets.filter((target) => target.enabled);
		const sumsPath = join(dir, 'SHA256SUMS');
		writeFileSync(
			sumsPath,
			enabledTargets
				.map(
					(target) => `${'a'.repeat(64)}  umbel-0.1.0-${target.target}.${target.archiveFormat}\n`
				)
				.join('')
		);

		const [inspected, wrongVer, makeBadBundle, badServerRes, desktopFixture, stableNotes] =
			await Promise.all([
				pythonPool.packer([
					'bundle-inspect',
					'--root',
					macRepo,
					'--version',
					'0.1.0-preview.0',
					'--bundle',
					bundlePath,
					'--archives-dir',
					archivesDir,
					'--require-sidecar',
				]),
				// Negative case: wrong version fails closed.
				pythonPool.packer([
					'bundle-inspect',
					'--root',
					macRepo,
					'--version',
					'0.1.0',
					'--bundle',
					bundlePath,
				]),
				// Negative case: Draft-07 schema violations inside bundle manifest fail closed.
				pythonPool.exec(
					`
import json, pathlib, sys, zipfile
src, dst = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        data = zin.read(info)
        if info.filename == 'manifest.json':
            m = json.loads(data.decode('utf-8'))
            m['server']['entry_point'] = 5
            m['server']['mcp_config']['platform_overrides']['darwin']['command'] = 7
            m['user_config']['workspace']['required'] = 'yes'
            data = json.dumps(m).encode('utf-8')
        zout.writestr(info, data)
`,
					[bundlePath, badBundle]
				),
				pythonPool.packer(['check-server-json', '--root', badServerRepo, '--dry-run']),
				// 4. Inspect both desktop platforms against the release target table.
				createDesktopBundleFixture(dir, { macFp, macHook }),
				// 5. Non-preview release notes omit "preview release" framing.
				pythonPool.packer([
					'release-notes',
					'--root',
					'.',
					'--version',
					'0.1.0',
					'--commit',
					'b'.repeat(40),
					'--checksums',
					sumsPath,
					'--image-digest',
					`sha256:${'c'.repeat(64)}`,
				]),
			]);

		assert.equal(inspected.status, 0, inspected.stderr);
		const inspectJson = JSON.parse(inspected.stdout);
		assert.deepEqual(inspectJson.platforms, ['darwin']);
		assert.equal(inspectJson.version, '0.1.0-preview.0');
		assert.equal(wrongVer.status, 1);
		assert.equal(makeBadBundle.status, 0, makeBadBundle.stderr);
		assert.equal(badServerRes.status, 1);
		assert.match(badServerRes.stderr, /isRequired|anyOf/);

		const { winArchives, builtWinBundle, bundlePath: winBundlePath } = desktopFixture;
		assert.match(builtWinBundle.stdout, /^platforms=darwin,win32$/m);

		const [badManifestRes, inspectedWin] = await Promise.all([
			pythonPool.packer([
				'bundle-inspect',
				'--root',
				macRepo,
				'--version',
				'0.1.0-preview.0',
				'--bundle',
				badBundle,
			]),
			pythonPool.packer([
				'bundle-inspect',
				'--root',
				'.',
				'--version',
				'0.1.0',
				'--bundle',
				winBundlePath,
				'--archives-dir',
				winArchives,
				'--require-sidecar',
			]),
		]);
		assert.equal(badManifestRes.status, 1);
		assert.match(badManifestRes.stderr, /expected type/);

		assert.equal(inspectedWin.status, 0, inspectedWin.stderr);
		assert.deepEqual(JSON.parse(inspectedWin.stdout).platforms, ['darwin', 'win32']);

		assert.equal(stableNotes.status, 0, stableNotes.stderr);
		assert.match(
			stableNotes.stdout,
			/\*\*Version:\*\* `0\.1\.0` \(release; tag `umbel-v0\.1\.0`\)/
		);
		assert.match(stableNotes.stdout, /## Upgrade and downgrade notice \(D234 F2\)/);
		assert.doesNotMatch(stableNotes.stdout, /This is a \*\*preview release\*\*/);
	});

	test('umbel_bundle.py extract_binary_from_archive validates zip members (#5222)', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-bundle-zip-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const { winRepo, winArchives, winPeBytes } = await createDesktopBundleFixture(dir);
		const winStem = 'umbel-0.1.0-x86_64-pc-windows-msvc';
		const winArchiveName = `${winStem}.zip`;
		const macArchiveName = 'umbel-0.1.0-universal-apple-darwin.tar.gz';
		const macArchiveBytes = readFileSync(join(winArchives, macArchiveName));
		const macArchiveShaBytes = readFileSync(join(winArchives, `${macArchiveName}.sha256`));

		const writeCustomWinZip = async (caseName, entries) => {
			const caseIn = join(dir, `zip-${caseName}-in`);
			const caseOut = join(dir, `zip-${caseName}-out`);
			mkdirSync(caseIn, { recursive: true });
			writeFileSync(join(caseIn, macArchiveName), macArchiveBytes);
			writeFileSync(join(caseIn, `${macArchiveName}.sha256`), macArchiveShaBytes);
			const zipPath = join(caseIn, winArchiveName);
			const writerRes = await pythonPool.archive({ file: zipPath, entries });
			assert.equal(writerRes.status, 0, writerRes.stderr);
			const storedRes = await pythonPool.exec(
				`
import json, struct, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'r') as zf:
    out = []
    for info in zf.infolist():
        unicode_paths = []
        extra = info.extra
        off = 0
        while off + 4 <= len(extra):
            tp, ln = struct.unpack_from('<HH', extra, off)
            payload = extra[off + 4 : off + 4 + ln]
            if tp == 0x7075 and len(payload) >= 5 and payload[0] == 1:
                unicode_paths.append(payload[5:].decode('utf-8'))
            off += 4 + ln
        out.append({'orig': info.orig_filename, 'unicodePaths': unicode_paths})
    print(json.dumps(out))
`,
				[zipPath]
			);
			assert.equal(storedRes.status, 0, storedRes.stderr);
			assert.deepEqual(
				JSON.parse(storedRes.stdout),
				entries.map((entry) => ({
					orig: entry.name,
					unicodePaths: entry.unicodePath !== undefined ? [entry.unicodePath] : [],
				})),
				`zip case ${caseName} should store exact original and Unicode Path member names`
			);
			const digest = sha256File(zipPath);
			writeFileSync(join(caseIn, `${winArchiveName}.sha256`), `${digest}  ${winArchiveName}\n`);
			return pythonPool.packer([
				'bundle',
				'--root',
				winRepo,
				'--version',
				'0.1.0',
				'--input-dir',
				caseIn,
				'--output-dir',
				caseOut,
				'--source-date-epoch',
				'1700000000',
			]);
		};

		const validWinBinaryEntry = {
			name: `${winStem}/umbel-first-party.exe`,
			b64: winPeBytes.toString('base64'),
		};

		const positiveCases = [
			// A Windows zip without Unix external_attr mode bits still passes.
			['dos-default', [validWinBinaryEntry]],
			// A zip with a valid Info-ZIP Unicode Path extra field (0x7075) still passes.
			[
				'unicode-path-valid',
				[
					validWinBinaryEntry,
					{ name: `${winStem}/cafe.txt`, unicodePath: `${winStem}/caf\u00e9.txt`, text: 'ok' },
				],
			],
			// A zip with a stale 0x7075 NameCRC32 after renaming still passes per ZIP APPNOTE 4.6.9.
			[
				'unicode-path-stale-crc',
				[
					validWinBinaryEntry,
					{ name: `${winStem}/original.txt`, text: 'orig' },
					{
						name: `${winStem}/renamed.txt`,
						unicodePath: `${winStem}/original.txt`,
						unicodePathCrcName: `${winStem}/original.txt`,
						text: 'renamed',
					},
				],
			],
		];

		const negativeCases = [
			[
				'parent-traversal',
				[validWinBinaryEntry, { name: '../escape.txt', text: 'bad' }],
				/Unsafe archive member/,
			],
			[
				'absolute-path',
				[validWinBinaryEntry, { name: '/etc/passwd', text: 'bad' }],
				/Unsafe archive member/,
			],
			[
				'windows-drive-path',
				[validWinBinaryEntry, { name: 'C:/evil.exe', text: 'bad' }],
				/Unsafe archive member/,
				'C:/evil.exe',
			],
			[
				'windows-drive-dotslash',
				[validWinBinaryEntry, { name: './C:/evil.exe', text: 'bad' }],
				/Unsafe archive member/,
				'./C:/evil.exe',
			],
			[
				'backslash-path',
				[validWinBinaryEntry, { name: `${winStem}\\evil.exe`, text: 'bad' }],
				/Unsafe archive member/,
				`${winStem}\\evil.exe`,
			],
			[
				'nul-byte',
				[validWinBinaryEntry, { name: `${winStem}/evil.exe\0.txt`, text: 'bad' }],
				/Unsafe archive member/,
				`${winStem}/evil.exe\0.txt`,
			],
			[
				'unicode-path-backslash',
				[
					validWinBinaryEntry,
					{ name: `${winStem}/ok.txt`, unicodePath: `${winStem}\\evil.exe`, text: 'bad' },
				],
				/Unsafe archive member/,
				`${winStem}\\evil.exe`,
			],
			[
				'unicode-path-nul',
				[
					validWinBinaryEntry,
					{
						name: `${winStem}/ok.txt`,
						unicodePath: `${winStem}/ok.txt\0/../evil`,
						text: 'bad',
					},
				],
				/Unsafe archive member/,
				`${winStem}/ok.txt\0/../evil`,
			],
			[
				'unicode-path-dir-mismatch',
				[
					validWinBinaryEntry,
					{
						name: `${winStem}/trojan.exe`,
						unicodePath: `${winStem}/dir/`,
						text: 'bad',
					},
				],
				/Unsafe archive member/,
				`${winStem}/trojan.exe`,
			],
			[
				'unicode-path-duplicate-cd',
				[
					validWinBinaryEntry,
					{
						name: validWinBinaryEntry.name,
						unicodePath: `${winStem}/readme.txt`,
						text: 'shadow',
					},
				],
				/Duplicate archive member/,
			],
			[
				'symlink',
				[validWinBinaryEntry, { name: `${winStem}/link`, linkname: '/etc/passwd' }],
				/link or special file/,
			],
			[
				'fifo-special-file',
				[
					validWinBinaryEntry,
					{ name: `${winStem}/pipe`, text: '', externalAttr: (0o010644 << 16) >>> 0 },
				],
				/link or special file/,
			],
			[
				'directory-mode-as-binary',
				[
					{
						...validWinBinaryEntry,
						externalAttr: (0o040755 << 16) >>> 0,
					},
				],
				/missing expected member/,
			],
			['duplicate-exact', [validWinBinaryEntry, validWinBinaryEntry], /Duplicate archive member/],
			[
				'duplicate-dotslash',
				[validWinBinaryEntry, { ...validWinBinaryEntry, name: `./${validWinBinaryEntry.name}` }],
				/Duplicate archive member/,
			],
		];

		const [[dosZipRes, unicodeZipRes, staleUnicodeZipRes], negResults] = await Promise.all([
			Promise.all(positiveCases.map(([name, entries]) => writeCustomWinZip(name, entries))),
			Promise.all(
				negativeCases.map(async ([label, entries, expectedError, expectedMember]) => ({
					label,
					expectedError,
					expectedMember,
					res: await writeCustomWinZip(label, entries),
				}))
			),
		]);

		assert.equal(dosZipRes.status, 0, dosZipRes.stderr);
		assert.equal(unicodeZipRes.status, 0, unicodeZipRes.stderr);
		assert.equal(staleUnicodeZipRes.status, 0, staleUnicodeZipRes.stderr);
		for (const { label, expectedError, expectedMember, res } of negResults) {
			assert.equal(res.status, 1, `zip case ${label} should fail, got stdout: ${res.stdout}`);
			assert.match(res.stderr, expectedError, `zip case ${label} stderr mismatch`);
			if (expectedMember) {
				assert.ok(
					res.stderr.includes(expectedMember),
					`zip case ${label} stderr should report original unsafe member name, got: ${res.stderr}`
				);
			}
		}
	});

	test('umbel_bundle.py inspect_bundle asserts Unix execute bits on non-.exe binaries (#5222)', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-bundle-exec-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const { winRepo, bundlePath: goodBundle } = await createDesktopBundleFixture(dir);

		const rewriteBundleAttrs = async (caseName, targetMember, createSystem, externalAttr) => {
			const caseDir = join(dir, `mode-${caseName}`);
			mkdirSync(caseDir, { recursive: true });
			const outBundle = join(caseDir, 'umbel-0.1.0.mcpb');
			const rewrite = await pythonPool.exec(
				`
import pathlib, sys, zipfile
src, dst, target, create_sys, ext_attr = (
    pathlib.Path(sys.argv[1]),
    pathlib.Path(sys.argv[2]),
    sys.argv[3],
    int(sys.argv[4]),
    int(sys.argv[5]),
)
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        data = zin.read(info)
        new_info = zipfile.ZipInfo(filename=info.filename, date_time=info.date_time)
        new_info.compress_type = info.compress_type
        new_info.create_system = info.create_system
        new_info.external_attr = info.external_attr
        if info.filename == target:
            new_info.create_system = create_sys
            new_info.external_attr = ext_attr
        zout.writestr(new_info, data)
`,
				[goodBundle, outBundle, targetMember, String(createSystem), String(externalAttr)]
			);
			assert.equal(rewrite.status, 0, rewrite.stderr);
			return pythonPool.packer([
				'bundle-inspect',
				'--root',
				winRepo,
				'--version',
				'0.1.0',
				'--bundle',
				outBundle,
			]);
		};

		const inspectCustomBundle = async (caseName, pythonPatch) => {
			const caseDir = join(dir, `bundle-${caseName}`);
			mkdirSync(caseDir, { recursive: true });
			const outBundle = join(caseDir, 'umbel-0.1.0.mcpb');
			const patched = await pythonPool.exec(pythonPatch, [goodBundle, outBundle]);
			assert.equal(patched.status, 0, patched.stderr);
			return pythonPool.packer([
				'bundle-inspect',
				'--root',
				winRepo,
				'--version',
				'0.1.0',
				'--bundle',
				outBundle,
			]);
		};

		const copyGoodBundlePreamble = `
import pathlib, struct, sys, zipfile, zlib
src, dst = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
`;

		const modeCases = [
			['unix-0644', 3, (0o100644 << 16) >>> 0],
			['unix-zero', 3, 0],
			['dos-create-system', 0, (0o100755 << 16) >>> 0],
		];
		const bundleCases = [
			[
				'disguised-dir-file',
				`${copyGoodBundlePreamble}
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        data = zin.read(info)
        new_info = zipfile.ZipInfo(filename=info.filename, date_time=info.date_time)
        new_info.compress_type = info.compress_type
        new_info.create_system = info.create_system
        new_info.external_attr = info.external_attr
        zout.writestr(new_info, data)
    trojan = zipfile.ZipInfo(filename='bin/trojan.exe')
    trojan.create_system = 3
    trojan.external_attr = 0o040755 << 16
    zout.writestr(trojan, b'payload')
`,
			],
			[
				'slash-dir-payload',
				`${copyGoodBundlePreamble}
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        data = zin.read(info)
        new_info = zipfile.ZipInfo(filename=info.filename, date_time=info.date_time)
        new_info.compress_type = info.compress_type
        new_info.create_system = info.create_system
        new_info.external_attr = info.external_attr
        zout.writestr(new_info, data)
    dir_payload = zipfile.ZipInfo(filename='bin/')
    dir_payload.create_system = 3
    dir_payload.external_attr = 0o040755 << 16
    zout.writestr(dir_payload, b'payload')
`,
			],
			[
				'unicode-path-alias',
				`${copyGoodBundlePreamble}
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        data = zin.read(info)
        if info.filename == 'LICENSE':
            alias = zipfile.ZipInfo(filename='bin/trojan.exe', date_time=info.date_time)
            alias.compress_type = info.compress_type
            alias.create_system = 3
            alias.external_attr = 0o100755 << 16
            raw_cd = alias._encodeFilenameFlags()[0]
            up = b'LICENSE'
            alias.extra = struct.pack('<HHBL', 0x7075, 5 + len(up), 1, zlib.crc32(raw_cd)) + up
            zout.writestr(alias, b'trojan-bytes')
            continue
        new_info = zipfile.ZipInfo(filename=info.filename, date_time=info.date_time)
        new_info.compress_type = info.compress_type
        new_info.create_system = info.create_system
        new_info.external_attr = info.external_attr
        zout.writestr(new_info, data)
`,
			],
		];

		const [winNoExec, modeResults, emptyDirRes, bundleResults] = await Promise.all([
			// Windows .exe binary without Unix execute bits still passes inspect_bundle.
			rewriteBundleAttrs('win-no-exec', 'bin/umbel-first-party.exe', 0, 0),
			// Non-.exe binary missing execute bits (0o644, 0, or DOS create_system=0) fails closed.
			Promise.all(
				modeCases.map(async ([label, createSys, extAttr]) => [
					label,
					await rewriteBundleAttrs(label, 'bin/umbel-first-party', createSys, extAttr),
				])
			),
			// An empty slash-terminated directory entry still passes inspect_bundle.
			inspectCustomBundle(
				'empty-dir',
				`${copyGoodBundlePreamble}
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        data = zin.read(info)
        new_info = zipfile.ZipInfo(filename=info.filename, date_time=info.date_time)
        new_info.compress_type = info.compress_type
        new_info.create_system = info.create_system
        new_info.external_attr = info.external_attr
        zout.writestr(new_info, data)
    dir_info = zipfile.ZipInfo(filename='bin/')
    dir_info.create_system = 3
    dir_info.external_attr = 0o040755 << 16
    zout.writestr(dir_info, b'')
`
			),
			// Disguised directory-mode file, slash-terminated directory with payload, and 0x7075 alias fail closed.
			Promise.all(
				bundleCases.map(async ([label, patch]) => [label, await inspectCustomBundle(label, patch)])
			),
		]);

		assert.equal(winNoExec.status, 0, winNoExec.stderr);
		for (const [label, res] of modeResults) {
			assert.equal(res.status, 1, `mode case ${label} should fail, got stdout: ${res.stdout}`);
			assert.match(res.stderr, /execute permissions/i, `mode case ${label} stderr mismatch`);
		}
		assert.equal(emptyDirRes.status, 0, emptyDirRes.stderr);
		for (const [label, res] of bundleResults) {
			assert.equal(res.status, 1, `bundle case ${label} should fail, got stdout: ${res.stdout}`);
			assert.match(res.stderr, /Unsafe bundle member/, `bundle case ${label} stderr mismatch`);
		}
	});

	test('umbel_bundle.py inspect_bundle rejects a bundle LICENSE that differs from repository LICENSE (#6785)', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-bundle-license-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const { winRepo, bundlePath: goodBundle } = await createDesktopBundleFixture(dir);
		const emptyBundleDir = join(dir, 'license-empty');
		mkdirSync(emptyBundleDir, { recursive: true });
		const emptyBundle = join(emptyBundleDir, 'umbel-0.1.0.mcpb');

		const res = await pythonPool.exec(
			`
import pathlib, sys, zipfile
sys.path.insert(0, str(pathlib.Path('scripts/release').resolve()))
import umbel_bundle

repo, src, empty_dst = (
    pathlib.Path(sys.argv[1]),
    pathlib.Path(sys.argv[2]),
    pathlib.Path(sys.argv[3]),
)

def assert_rejected(label, bundle):
    try:
        umbel_bundle.inspect_bundle(
            root=repo,
            version='0.1.0',
            bundle_path=bundle,
            archives_dir=None,
            require_sidecar=False,
        )
    except ValueError as err:
        assert 'LICENSE' in str(err), f'{label}: {err}'
    else:
        raise AssertionError(f'{label}: inspect_bundle accepted mismatched LICENSE')

with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(empty_dst, 'w') as zout:
    for info in zin.infolist():
        data = b'' if info.filename == 'LICENSE' else zin.read(info)
        new_info = zipfile.ZipInfo(filename=info.filename, date_time=info.date_time)
        new_info.compress_type = info.compress_type
        new_info.create_system = info.create_system
        new_info.external_attr = info.external_attr
        zout.writestr(new_info, data)

assert_rejected('empty', empty_dst)
(repo / 'LICENSE').write_bytes(b'corrupted license\\n')
assert_rejected('mismatched', src)
`,
			[winRepo, goodBundle, emptyBundle]
		);
		assert.equal(res.status, 0, res.stderr);
	});

	test('umbel_bundle.py validate_draft7 rejects unknown keywords, trailing newlines, and non-ASCII digits (#5222)', async (t) => {
		const dir = mkdtempSync(join(tmpdir(), 'afd-umbel-bundle-draft7-'));
		t.after(() => rmSync(dir, { recursive: true, force: true }));

		const { winRepo, bundlePath: goodBundle } = await createDesktopBundleFixture(dir);

		const newlineDir = join(dir, 'newline-bundle-dir');
		mkdirSync(newlineDir, { recursive: true });
		const newlineNamedBundle = join(newlineDir, 'umbel-0.1.0.mcpb');

		const [draft7Test, mkNewlineBundle] = await Promise.all([
			pythonPool.exec(`
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path('scripts/release').resolve()))
import umbel_bundle

def expect_error(label, fn, needle):
    try:
        fn()
    except ValueError as err:
        if needle not in str(err):
            raise AssertionError(f'{label}: expected {needle!r} in {str(err)!r}')
    else:
        raise AssertionError(f'{label}: expected ValueError containing {needle!r}')

# Unsupported Draft-07 keywords fail closed (even on unvisited optional branches/definitions).
for label, schema, instance in [
    ('minItems', {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1}, ['a']),
    ('uniqueItems', {'type': 'array', 'items': {'type': 'string'}, 'uniqueItems': True}, ['a']),
    ('if-then', {'type': 'object', 'if': {'required': ['a']}, 'then': {'required': ['b']}}, {}),
    ('oneOf', {'oneOf': [{'type': 'string'}, {'type': 'number'}]}, 'x'),
    (
        'unvisited-optional-prop',
        {
            'type': 'object',
            'properties': {'opt': {'type': 'array', 'items': {'type': 'string'}, 'minItems': 1}},
        },
        {},
    ),
    (
        'unvisited-definition',
        {
            '$ref': '#/definitions/Used',
            'definitions': {
                'Used': {'type': 'string'},
                'Unused': {'type': 'number', 'minimum': 0},
            },
        },
        'ok',
    ),
    ('tuple-items', {'type': 'array', 'items': [{'type': 'string'}]}, ['a']),
    (
        'ref-with-validation-sibling',
        {'$ref': '#/definitions/S', 'minLength': 2, 'definitions': {'S': {'type': 'string'}}},
        'a',
    ),
]:
    expect_error(
        label,
        lambda s=schema, inst=instance: umbel_bundle.validate_draft7(inst, s, s),
        'unsupported',
    )

# Annotation allowlist keywords pass cleanly.
annotated = {
    '$schema': 'http://json-schema.org/draft-07/schema#',
    '$id': 'https://example.test/schema.json',
    '$comment': 'comment',
    'title': 'Annotated',
    'description': 'desc',
    'default': 'hello',
    'example': 'hello',
    'examples': ['hello'],
    'definitions': {},
    'type': 'string',
}
umbel_bundle.validate_draft7('hello', annotated, annotated)

# ^...$ patterns reject trailing newlines and non-ASCII digits while preserving escaped $ and character classes.
for pat, good, bad in [
    (r'^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$', 'io.github.lushly-dev/umbel', 'io.github.lushly-dev/umbel\\n'),
    (r'^\\d+x\\d+$', '48x48', '48x48\\n'),
    (r'^\\d+x\\d+$', '48x48', '\\u0664\\u0668x\\u0664\\u0668'),
    (r'^[\\d]+$', '42', '\\u0664\\u0662'),
    (r'^[a-f0-9]{64}$', 'a' * 64, 'a' * 64 + '\\n'),
    (r'^[a$]+$', 'a$', 'a$\\n'),
    (r'^\\\\$', '\\\\', '\\\\\\n'),
    (r'^foo|bar$', 'xbar', 'xbar\\n'),
]:
    s = {'type': 'string', 'pattern': pat}
    umbel_bundle.validate_draft7(good, s, s)
    expect_error(
        f'pattern:{pat}:{bad!r}',
        lambda s=s, b=bad: umbel_bundle.validate_draft7(b, s, s),
        'does not match pattern',
    )

# Unanchored escaped $ and alternation ^foo|bar$ leading branch remain valid.
loc_schema = {'type': 'string', 'pattern': r'\\$\\{locale\\}'}
umbel_bundle.validate_draft7('locales/\${locale}.json', loc_schema, loc_schema)
alt_schema = {'type': 'string', 'pattern': r'^foo|bar$'}
umbel_bundle.validate_draft7('foo\\n', alt_schema, alt_schema)
`),
			// End-to-end: trailing newline inside MCPB icon size fails bundle-inspect via Draft-07 pattern check.
			pythonPool.exec(
				`
import json, pathlib, sys, zipfile
src, dst = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        data = zin.read(info)
        if info.filename == 'manifest.json':
            m = json.loads(data.decode('utf-8'))
            m['icons'] = [{'src': 'icon.png', 'size': '48x48\\n'}]
            data = json.dumps(m).encode('utf-8')
        zout.writestr(info, data)
`,
				[goodBundle, newlineNamedBundle]
			),
		]);
		assert.equal(draft7Test.status, 0, draft7Test.stderr);
		assert.equal(mkNewlineBundle.status, 0, mkNewlineBundle.stderr);
		const newlineInspect = await pythonPool.packer([
			'bundle-inspect',
			'--root',
			winRepo,
			'--version',
			'0.1.0',
			'--bundle',
			newlineNamedBundle,
		]);
		assert.equal(newlineInspect.status, 1, newlineInspect.stdout);
		assert.match(newlineInspect.stderr, /does not match pattern/);
	});

	test('CLI entrypoints execute release-native.py and pack-umbel-release.py directly as subprocesses', async (t) => {
		const candidate = await fixture(t, 'python');
		const [guardOk, guardErr, packerOk, packerErr] = await Promise.all([
			runAsync(python3().file, [
				...python3().args,
				guard,
				'--root',
				candidate.root,
				'--unit',
				'afd-python',
				'--route',
				'pypi-tag',
				'--tag',
				candidate.tag,
			]),
			runAsync(python3().file, [
				...python3().args,
				guard,
				'--root',
				candidate.root,
				'--unit',
				'unknown-unit',
				'--route',
				'pypi-tag',
				'--tag',
				candidate.tag,
			]),
			runAsync(python3().file, [...python3().args, packer, 'matrix', '--root', '.']),
			runAsync(python3().file, [
				...python3().args,
				packer,
				'should-advance-preview',
				'--version',
				'0.1.0',
			]),
		]);
		assert.equal(guardOk.status, 0, guardOk.stderr);
		assert.equal(JSON.parse(guardOk.stdout).unit, 'afd-python');
		rejected(guardErr, /Unknown native release unit/);
		assert.equal(packerOk.status, 0, packerOk.stderr);
		assert.ok(Array.isArray(JSON.parse(packerOk.stdout).build));
		assert.equal(packerErr.status, 1);
		assert.match(packerErr.stderr, /X\.Y\.Z-preview\.N/);
	});

	test('Python worker pool isolates env, stdin, sys.path, and errors within a bounded worker count', async (t) => {
		const pool = createPythonWorkerPool({ maxWorkers: 1 });
		t.after(() => pool.close());

		const withEnv = await pool.exec(
			'import os, sys; os.environ["TEST_DIRECT_LEAK"] = "leaked"; sys.path.insert(0, "/nonexistent-test-path"); print(os.environ.get("TEST_ISOLATION_VAR", ""), sys.stdin.read().strip())',
			[],
			{ env: { TEST_ISOLATION_VAR: 'scoped-val' }, input: 'hello-stdin\n' }
		);
		assert.equal(withEnv.status, 0, withEnv.stderr);
		assert.equal(withEnv.stdout.trim(), 'scoped-val hello-stdin');

		const exitNonZero = await pool.exec('import sys; sys.exit(7)');
		assert.equal(exitNonZero.status, 7);

		const afterCalls = await pool.exec(
			'import os, sys; print(os.environ.get("TEST_ISOLATION_VAR", "MISSING"), os.environ.get("TEST_DIRECT_LEAK", "MISSING"), os.environ.get("PYTHONUTF8", "UNSET"), "/nonexistent-test-path" in sys.path, repr(sys.stdin.read()))'
		);
		assert.equal(afterCalls.status, 0, afterCalls.stderr);
		assert.equal(
			afterCalls.stdout.trim(),
			`MISSING MISSING ${process.env.PYTHONUTF8 ?? 'UNSET'} False ''`
		);
		// runAsync closes stdin when no input is passed, matching spawnSync EOF behaviour.
		const eofRes = await runAsync(
			python3().file,
			[...python3().args, '-c', 'import sys; print(repr(sys.stdin.read()))'],
			{ timeout: 2_000 }
		);
		assert.equal(eofRes.status, 0, eofRes.stderr);
		assert.equal(eofRes.stdout.trim(), "''");
		assert.equal(pool.stats().spawned, 1);
		assert.ok(
			pythonPool.stats().spawned <= PYTHON_POOL_SIZE,
			`shared pool spawned ${pythonPool.stats().spawned} > ${PYTHON_POOL_SIZE}`
		);
	});
});

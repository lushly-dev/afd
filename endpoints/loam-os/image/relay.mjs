// The Loam OS relay (M1 step 6, #2918): a machine's only way to the host's network proxy.
//
// A machine runs with no network at all (`--network none`): no interface but loopback, no route,
// no resolver. For each step the host starts this script in the machine through the runtime's
// own `exec`, as an unprivileged user that is not the steps' user, and talks to it over its
// standard input and output. The script listens on 127.0.0.1, on a port the kernel picks or the
// one its first argument names, says which in its first frame, and carries the bytes of each
// connection a step makes to that port to the host and back, unread. The host's proxy reads each
// connection's HTTP CONNECT request, allows or refuses it by the step's policy and counts both;
// nothing here decides anything.
//
// A frame is one byte of type, four of connection id and four of length (both big-endian), then
// that many bytes. From the relay: `H` (hello, the port in ASCII), `O` (a connection opened), `D`
// (its bytes) and `C` (it closed). From the host: `D` and `C`. The script ends when its standard
// input ends, which is how the host ends a step's network, or at any frame it cannot read.
//
// It uses nothing but Node's own modules, and the image keeps it, and Node, where only root
// writes (/usr/local), so the code under validation cannot change what carries its bytes.

import net from 'node:net';

const MAX_PAYLOAD = 16 * 1024;
const MAX_CONNECTIONS = 256;
const HEADER = 9;

const sockets = new Map();
let next = 1;
let pending = Buffer.alloc(0);

function frame(type, id, payload = Buffer.alloc(0)) {
	const head = Buffer.alloc(HEADER);
	head.write(type, 0, 'latin1');
	head.writeUInt32BE(id >>> 0, 1);
	head.writeUInt32BE(payload.length, 5);
	return Buffer.concat([head, payload]);
}

// Write to the host; while the host's pipe is full every connection waits, so memory stays bounded.
function send(type, id, payload) {
	if (!process.stdout.write(frame(type, id, payload))) {
		for (const socket of sockets.values()) socket.pause();
	}
}

process.stdout.on('drain', () => {
	for (const socket of sockets.values()) socket.resume();
});
process.stdout.on('error', () => process.exit(0));

function closed(id) {
	if (sockets.delete(id)) send('C', id);
}

const server = net.createServer((socket) => {
	const id = next;
	next = (next + 1) >>> 0 || 1;
	sockets.set(id, socket);
	send('O', id);
	socket.on('data', (bytes) => {
		for (let at = 0; at < bytes.length; at += MAX_PAYLOAD) {
			send('D', id, bytes.subarray(at, at + MAX_PAYLOAD));
		}
	});
	socket.on('end', () => closed(id));
	socket.on('close', () => closed(id));
	socket.on('error', () => closed(id));
});
server.maxConnections = MAX_CONNECTIONS;

function fail() {
	process.exit(2);
}

process.stdin.on('data', (bytes) => {
	pending = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
	while (pending.length >= HEADER) {
		const type = pending.toString('latin1', 0, 1);
		const id = pending.readUInt32BE(1);
		const length = pending.readUInt32BE(5);
		if (length > MAX_PAYLOAD) fail();
		if (pending.length < HEADER + length) break;
		const payload = pending.subarray(HEADER, HEADER + length);
		pending = pending.subarray(HEADER + length);
		const socket = sockets.get(id);
		if (type === 'D') {
			if (socket && !socket.write(Buffer.from(payload))) {
				process.stdin.pause();
				socket.once('drain', () => process.stdin.resume());
				socket.once('close', () => process.stdin.resume());
			}
		} else if (type === 'C') {
			// The host closed it: end it once what is already written has gone, so a response the
			// host sent just before its close is never cut short.
			if (socket) {
				sockets.delete(id);
				socket.end();
			}
		} else {
			fail();
		}
	}
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));

// The port to listen on: the kernel's pick, or the one named, for a step a restarted host takes up
// again (#4464), which was told that port when it started. The relay that served it before ends
// when its host's input closes, so a port still held is tried again for a while.
const wanted = process.argv[2] === undefined ? 0 : Number(process.argv[2]);
if (!Number.isInteger(wanted) || wanted < 0 || wanted > 65535) fail();
const RETRY_FOR = 5_000;
const tried = Date.now();

server.on('error', (error) => {
	if (error.code === 'EADDRINUSE' && wanted !== 0 && Date.now() - tried < RETRY_FOR) {
		setTimeout(() => server.listen(wanted, '127.0.0.1'), 100);
		return;
	}
	fail();
});
server.on('listening', () => {
	send('H', 0, Buffer.from(String(server.address().port), 'latin1'));
});
server.listen(wanted, '127.0.0.1');

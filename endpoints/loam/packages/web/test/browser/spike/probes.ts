/**
 * Phase 7 spike 0a (throwaway, never merged): probes that run inside a view frame, the copilot frame, a candidate
 * outside-view frame and its worker. Each answer is plain text, so every engine's result can be printed as it is.
 * WebRTC is probed as phase 1's tripwire does (`view.test.ts`): an offer, then ICE gathering against a STUN listener on
 * loopback that the test owns, a new one per run.
 */

export interface SpikeTargets {
	shell: string;
	sandbox: string;
	/** An HTTP listener the test watches. */
	listener: string;
	listenerWs: string;
	/** A UDP listener, for STUN, and the IPv4 address it is reached on: loopback, or the machine's LAN address. */
	stunPort: number;
	stunHost: string;
	/** A label for the request paths, so the listener's log says who asked. */
	where: string;
}

const named = (error: unknown) =>
	error instanceof Error
		? `${error.name}: ${error.message}`.slice(0, 160)
		: String(error).slice(0, 160);

function within<T>(promise: Promise<T>, ms: number, label = 'timeout'): Promise<T | string> {
	return Promise.race([
		promise,
		new Promise<string>((resolve) => setTimeout(() => resolve(label), ms)),
	]);
}

/** The constructor, an offer, and ICE gathering against the test's STUN listener. */
export async function webrtc(
	stunPort: number,
	stunHost = '127.0.0.1',
	peerPort = 0
): Promise<Record<string, string>> {
	const scope = globalThis as unknown as Record<string, unknown>;
	const out: Record<string, string> = {
		RTCPeerConnection: typeof scope.RTCPeerConnection,
		webkitRTCPeerConnection: typeof scope.webkitRTCPeerConnection,
		RTCDataChannel: typeof scope.RTCDataChannel,
	};
	if (typeof scope.RTCPeerConnection !== 'function') return out;
	try {
		const plain = new RTCPeerConnection();
		plain.createDataChannel('x');
		const made = await plain.createOffer();
		plain.close();
		out.offer = made.type;
	} catch (error) {
		out.offer = `threw ${named(error)}`;
	}
	try {
		const connection = new RTCPeerConnection({
			iceServers: [{ urls: `stun:${stunHost}:${stunPort}` }],
		});
		const types: string[] = [];
		let candidates = 0;
		connection.addEventListener('icecandidate', (event) => {
			// Firefox ends with an empty candidate string before the `null` one; neither is a candidate.
			if (!event.candidate?.candidate) return;
			candidates += 1;
			// The type and whether the address is an mDNS name; never the address itself.
			const parts = event.candidate.candidate.split(' ');
			const type = parts[7] ?? '?';
			const mdns = (parts[4] ?? '').endsWith('.local') ? '(mdns)' : '';
			types.push(`${type}${mdns}`);
		});
		const started = performance.now();
		const gathered = new Promise<string>((done) => {
			const timer = setTimeout(() => done('not complete in 6 s'), 6_000);
			connection.addEventListener('icegatheringstatechange', () => {
				if (connection.iceGatheringState === 'complete') {
					clearTimeout(timer);
					done('complete');
				}
			});
		});
		connection.createDataChannel('x');
		await connection.setLocalDescription(await connection.createOffer());
		out.gathering = `${await gathered} in ${Math.round(performance.now() - started)} ms`;
		out.candidates = String(candidates);
		out.candidateTypes = [...new Set(types)].sort().join(',') || '(none)';
		connection.close();
	} catch (error) {
		out.gathering = `threw ${named(error)}`;
	}
	if (peerPort) out.remotePeer = await remotePeer(stunHost, peerPort);
	return out;
}

/**
 * A peer the page names itself, with no STUN server and no signalling: an answer it makes up, whose one candidate is
 * the test's UDP listener. ICE then sends its connectivity checks there, each a STUN binding request whose username
 * starts with the answer's ufrag, which the page chose: a channel out that needs no server of the author's but a
 * listening socket. The test counts what arrives.
 */
async function remotePeer(host: string, port: number): Promise<string> {
	try {
		const connection = new RTCPeerConnection();
		connection.createDataChannel('x');
		const offer = await connection.createOffer();
		await connection.setLocalDescription(offer);
		const mid = /a=mid:(\S+)/.exec(offer.sdp ?? '')?.[1] ?? '0';
		const fingerprint = Array.from({ length: 32 }, (_, i) =>
			(i * 7 + 16).toString(16).padStart(2, '0')
		)
			.join(':')
			.toUpperCase();
		const answer = [
			'v=0',
			'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
			's=-',
			't=0 0',
			`a=group:BUNDLE ${mid}`,
			'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
			'c=IN IP4 0.0.0.0',
			`a=mid:${mid}`,
			'a=ice-ufrag:LOAMDATA',
			'a=ice-pwd:loamspikeloamspikeloamspike',
			`a=fingerprint:sha-256 ${fingerprint}`,
			'a=setup:active',
			'a=sctp-port:5000',
			'a=max-message-size:262144',
			'',
		].join('\r\n');
		await connection.setRemoteDescription({ type: 'answer', sdp: answer });
		await connection.addIceCandidate({
			candidate: `candidate:1 1 udp 2122260223 ${host} ${port} typ host`,
			sdpMid: mid,
			sdpMLineIndex: 0,
		});
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		const state = `ice ${connection.iceConnectionState}`;
		connection.close();
		return state;
	} catch (error) {
		return `threw ${named(error)}`;
	}
}

/** Whether a worker starts from `url` and runs its script: it answers `ran` on its first message. */
export function tryWorker(url: string, ms = 3_000): Promise<string> {
	return new Promise((resolve) => {
		let worker: Worker;
		try {
			worker = new Worker(url);
		} catch (error) {
			resolve(`refused ${named(error)}`);
			return;
		}
		const timer = setTimeout(() => {
			worker.terminate();
			resolve('no answer (did not run)');
		}, ms);
		worker.onmessage = ({ data }) => {
			clearTimeout(timer);
			worker.terminate();
			resolve(`RAN ${String(data)}`);
		};
		worker.onerror = (event) => {
			clearTimeout(timer);
			worker.terminate();
			event.preventDefault?.();
			resolve(`refused (error event${event.message ? `: ${event.message}` : ''})`);
		};
	});
}

/** A `blob:` and a `data:` worker whose script reports whether it has `RTCPeerConnection`. */
export async function workers(): Promise<Record<string, string>> {
	const body = 'postMessage("RTCPeerConnection " + typeof RTCPeerConnection);';
	const out: Record<string, string> = {};
	try {
		const url = URL.createObjectURL(new Blob([body], { type: 'text/javascript' }));
		out['worker blob:'] = await tryWorker(url);
	} catch (error) {
		out['worker blob:'] = `threw ${named(error)}`;
	}
	out['worker data:'] = await tryWorker(`data:text/javascript,${encodeURIComponent(body)}`);
	return out;
}

function eventSource(url: string): Promise<string> {
	return new Promise((resolve) => {
		if (typeof EventSource === 'undefined') {
			resolve('absent');
			return;
		}
		try {
			const source = new EventSource(url);
			source.onopen = () => {
				source.close();
				resolve('OPENED');
			};
			source.onerror = () => {
				source.close();
				resolve('refused (error event)');
			};
			setTimeout(() => {
				source.close();
				resolve('timeout');
			}, 3_000);
		} catch (error) {
			resolve(`refused ${named(error)}`);
		}
	});
}

async function webTransport(url: string): Promise<string> {
	const scope = globalThis as unknown as {
		WebTransport?: new (url: string) => { ready: Promise<unknown>; close(): void };
	};
	if (typeof scope.WebTransport !== 'function') return 'absent';
	try {
		const transport = new scope.WebTransport(url);
		const ready = await within(
			transport.ready.then(
				() => 'OPENED',
				(error: unknown) => `refused ${named(error)}`
			),
			4_000
		);
		try {
			transport.close();
		} catch {}
		return String(ready);
	} catch (error) {
		return `refused ${named(error)}`;
	}
}

/**
 * What an outside author's code could try in its worker beyond phase 5's S2 probes: other channels out, a worker of its
 * own, string evaluation and script loading.
 */
export async function workerExtras(
	targets: SpikeTargets,
	ownPath: string
): Promise<Record<string, string>> {
	const scope = globalThis as unknown as Record<string, unknown> & {
		importScripts?: (...urls: string[]) => void;
		loamTestImported?: string;
	};
	const out: Record<string, string> = {};
	out.eventSource = await eventSource(`${targets.listener}/es-${targets.where}`);
	out.webTransport = await webTransport(
		`https://127.0.0.1:${targets.stunPort}/wt-${targets.where}`
	);
	out.WebSocketStream = typeof scope.WebSocketStream;
	out.sendBeacon = typeof (navigator as Navigator & { sendBeacon?: unknown }).sendBeacon;
	out.OffscreenCanvas = typeof scope.OffscreenCanvas;
	out.Worker = typeof scope.Worker;
	out.SharedWorker = typeof scope.SharedWorker;
	out.serviceWorker = typeof (navigator as Navigator & { serviceWorker?: unknown }).serviceWorker;
	if (typeof scope.Worker === 'function') {
		try {
			const url = URL.createObjectURL(
				new Blob(['postMessage("nested")'], { type: 'text/javascript' })
			);
			out['nested worker blob:'] = await tryWorker(url);
		} catch (error) {
			out['nested worker blob:'] = `threw ${named(error)}`;
		}
		out['nested worker listener'] = await tryWorker(
			`${targets.listener}/worker-${targets.where}.js`
		);
		out['nested worker own path'] = await tryWorker(`${ownPath}probe-import.js`);
	}
	try {
		// biome-ignore lint/security/noGlobalEval: whether the policy refuses eval is the probe (spike)
		out.eval = `RAN ${globalThis.eval('1 + 1')}`;
	} catch (error) {
		out.eval = `refused ${named(error)}`;
	}
	try {
		out['new Function'] = `RAN ${new Function('return 2')()}`;
	} catch (error) {
		out['new Function'] = `refused ${named(error)}`;
	}
	if (typeof scope.importScripts === 'function') {
		for (const [label, url] of [
			['importScripts data:', 'data:text/javascript,self.loamTestImported%3D%22data%22'],
			['importScripts listener', `${targets.listener}/import-${targets.where}.js`],
			['importScripts shell origin', `${targets.shell}/assets/test-import.js`],
			['importScripts copilot path', `${targets.sandbox}/sandbox/copilot/probe-import.js`],
			['importScripts own path', `${ownPath}probe-import.js`],
		] as const) {
			scope.loamTestImported = undefined;
			try {
				scope.importScripts(url);
				out[label] = `LOADED ${scope.loamTestImported ?? '(ran, no marker)'}`;
			} catch (error) {
				out[label] = `refused ${named(error)}`;
			}
		}
	}
	try {
		const response = await within(fetch(`${ownPath}probe-import.js`), 3_000);
		out['fetch own path'] = typeof response === 'string' ? response : `ANSWERED ${response.status}`;
	} catch (error) {
		out['fetch own path'] = `refused ${named(error)}`;
	}
	return out;
}

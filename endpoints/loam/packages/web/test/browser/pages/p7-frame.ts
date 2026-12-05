/**
 * Phase 7 spike 0a (throwaway): a probe in the copilot frame's own document, served on the copilot's path under its
 * header policy beside the production `bootstrap.js`. It answers on the port its parent sends first: WebRTC in this
 * document, and whether a `blob:` worker (as the bootstrap starts) has `RTCPeerConnection`.
 */
import { webrtc, workers } from '../spike/probes';

const violations: string[] = [];
document.addEventListener('securitypolicyviolation', (event) =>
	violations.push(`${event.effectiveDirective} ${event.blockedURI}`.slice(0, 160))
);

let answered = false;
window.addEventListener('message', async (event) => {
	if (event.source !== window.parent || answered || event.ports.length !== 1) return;
	const config = (
		event.data as { loamP7?: { stunPort: number; stunHost: string; peerPort: number } } | null
	)?.loamP7;
	const port = event.ports[0];
	if (!config || !port) return;
	answered = true;
	const result: Record<string, unknown> = {
		origin: self.origin,
		policyMeta: document.querySelector('meta[http-equiv]')?.getAttribute('content') ?? '(none)',
		scripts: Array.from(document.scripts).map((script) => script.src.replace(/^.*\/sandbox\//, '')),
	};
	try {
		Object.assign(result, await webrtc(config.stunPort, config.stunHost, config.peerPort));
	} catch (error) {
		result.webrtc = `threw ${String(error)}`;
	}
	Object.assign(result, await workers());
	await new Promise((resolve) => setTimeout(resolve, 200));
	result.violations = [...new Set(violations)];
	port.postMessage(result);
});

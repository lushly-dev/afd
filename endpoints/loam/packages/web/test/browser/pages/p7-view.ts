/**
 * Phase 7 spike 0a (throwaway): a view's own script, inline in its HTML, run in the opaque inner frame under today's
 * `INNER_CSP` (and the proxy's policy, which a `srcdoc` document also holds). `window.P7` carries the STUN port. It
 * answers through the proxy with `{ loamP7 }`.
 */
import { webrtc, workers } from '../spike/probes';

const config = (
	window as unknown as { P7: { stunPort: number; stunHost: string; peerPort: number } }
).P7;
const violations: string[] = [];
document.addEventListener('securitypolicyviolation', (event) =>
	violations.push(`${event.effectiveDirective} ${event.blockedURI}`.slice(0, 160))
);

void (async () => {
	const result: Record<string, unknown> = { origin: self.origin };
	try {
		Object.assign(result, await webrtc(config.stunPort, config.stunHost, config.peerPort));
	} catch (error) {
		result.webrtc = `threw ${String(error)}`;
	}
	Object.assign(result, await workers());
	await new Promise((resolve) => setTimeout(resolve, 200));
	result.violations = [...new Set(violations)];
	parent.postMessage({ loamP7: result }, '*');
})();

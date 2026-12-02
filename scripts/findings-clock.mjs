/**
 * Wall-clock vs. monotonic-clock watch for proof runs that rely on file modification times
 * (lushly-dev/afd#3414, #3442).
 */

/** The share of an interval a slew may take back: macOS's 5 ms a second, and room for drift. */
const SLEW = 0.006;

/** How often clockWatch is sampled during a proof. */
export const CLOCK_SAMPLE_MS = 1000;

/** A gap between clockWatch readings longer than this cannot tell a drop's slew from a step. */
export const LONG_GAP_MS = 5000;

/**
 * A watch on the wall clock against a monotonic one for a tree's proof. Each `sample()` reads how
 * far the wall clock is ahead of the monotonic one; between two readings, a drop beyond what a
 * slew can do (0.6% of the interval: macOS slews by at most 5 ms a second, plus room for the two
 * clocks' rate difference) is added to a running excess, which a rise pays back but never below
 * zero. An excess over 50 ms is a step back. `behind()` samples and returns the largest excess, or
 * 0. A slew at up to 5 ms a second never trips it while readings come each second; small steps
 * back add up; a step forward then back trips it as a step back alone would.
 *
 * A step back (during a build, between steps, in a stamping wait, after a step forward) leaves
 * make comparing sources and objects across it, so a verdict could rest on a stale build
 * (#3414). Isolated C++ groups build into fresh empty folders and skip this check (#3442), while
 * non-isolated and opaque `--command` groups still consult it; `seen` is sticky, so a step seen
 * during an isolated group still stops the run at a later non-isolated group in the same tree. It
 * is sampled each second through the proof (when the event loop is free), at each step's exit,
 * before each stamp and after each group; a drop of more than 50 ms across a gap of over 5 s (a
 * blocked event loop) counts as a step back too, since it may be one. Not seen on non-isolated
 * builds: a step back within 50 ms plus 0.6% of the time between two samples (about 56 ms at one a
 * second), and two steps between samples that net to no step back (forward, then back by less).
 * Each reading takes the wall clock between two monotonic reads and is taken again when they are
 * more than 5 ms apart; after five wide tries it is skipped.
 */
export function clockWatch({ now = Date.now, elapsed = () => performance.now() } = {}) {
	// A reading whose monotonic reads stay more than 5 ms apart is inconclusive: null.
	const read = () => {
		for (let tries = 0; tries < 5; tries++) {
			const before = elapsed();
			const wall = now();
			const after = elapsed();
			if (after - before <= 5)
				return { ahead: wall - (before + after) / 2, at: (before + after) / 2 };
		}
		return null;
	};
	let last = null;
	let excess = 0;
	let seen = 0;
	const sample = () => {
		const reading = read();
		if (!reading) return;
		if (last) {
			const drop = last.ahead - reading.ahead;
			const gap = reading.at - last.at;
			excess = Math.max(0, excess + drop - gap * SLEW);
			if (excess > 50) seen = Math.max(seen, excess);
			// Over a gap of more than 5 s a drop could be a slew or a step back: it is not trusted.
			if (gap > LONG_GAP_MS && drop > 50) seen = Math.max(seen, drop);
		}
		last = reading;
	};
	/** The largest step back any sample saw (one is taken now), or 0. */
	const behind = () => {
		sample();
		return seen;
	};
	sample();
	return { sample, behind };
}

/** Calls `sample` each `ms` until the returned function is called, without holding the process open. */
export function intervalTicker(sample, ms) {
	const ticks = setInterval(sample, ms);
	ticks.unref?.();
	return () => clearInterval(ticks);
}

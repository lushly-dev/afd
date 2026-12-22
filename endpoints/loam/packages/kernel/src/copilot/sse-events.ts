/**
 * @fileoverview A provider's server-sent events as the trusted host reads them (phase 5 specification, 4.2, 4.4 and
 * 9.5; #5547): each event's JSON object, whole, however its bytes, lines and `data:` fields are split.
 */

export interface SseEvent {
	data: Record<string, unknown>;
	json: string;
}

function parse(text: string): SseEvent[] {
	const json = text.trim();
	if (!json.startsWith('{')) return [];
	try {
		return [{ data: JSON.parse(json) as Record<string, unknown>, json }];
	} catch {
		return [];
	}
}

const encoder = new TextEncoder();
/** How many of an event's first lines tell what it is. */
const START_LINES = 8;

/**
 * Joins an event's `data:` lines as a consumer does. An object on one line is given as soon as its line ends, and one
 * over several lines at the blank line that ends the event, so each event is parsed at most twice.
 */
export class SseEvents {
	#line = '';
	#lineBytes = 0;
	#endedByCr = false;
	#held: string[] = [];
	#heldBytes = 0;
	readonly #decoder = new TextDecoder();

	/** The bytes read of an event that has not ended: its `data:` lines so far and the unfinished line. */
	get pendingBytes(): number {
		return this.#heldBytes + this.#lineBytes;
	}

	/** How the event that has not ended starts, as one `data:` line. */
	get pendingStart(): string {
		return this.#held.length === 0
			? this.#line
			: `data:${[...this.#held.slice(0, START_LINES), this.#line.slice(5)].join('\n')}`;
	}

	read(chunk: Uint8Array): SseEvent[] {
		const lastEnd = Math.max(chunk.lastIndexOf(0x0a), chunk.lastIndexOf(0x0d));
		this.#lineBytes = chunk.byteLength - (lastEnd + 1) + (lastEnd < 0 ? this.#lineBytes : 0);
		return this.#split(this.#decoder.decode(chunk, { stream: true }));
	}

	/** The events the stream's end leaves unterminated. */
	finish(): SseEvent[] {
		return this.#split(`${this.#decoder.decode()}\n\n`);
	}

	#split(text: string): SseEvent[] {
		if (text === '') return [];
		// A CR ends its line at once, so an LF that starts the next chunk is the rest of a CRLF.
		const rest = this.#endedByCr && text.startsWith('\n') ? text.slice(1) : text;
		this.#endedByCr = text.endsWith('\r');
		const lines = (this.#line + rest).split(/\r\n|\n|\r/);
		this.#line = lines.pop() ?? '';
		return lines.flatMap((line) => this.#take(line));
	}

	#take(line: string): SseEvent[] {
		if (line === '') {
			this.#heldBytes = 0;
			return parse(this.#held.splice(0).join('\n'));
		}
		if (!line.startsWith('data:')) return [];
		const field = line.slice(5);
		if (this.#held.length === 0) {
			const whole = parse(field);
			if (whole.length > 0) return whole;
			// Neither starts an object, and a server may send no blank line after it.
			if (['', '[DONE]'].includes(field.trim())) return [];
		}
		this.#held.push(field);
		this.#heldBytes += encoder.encode(line).byteLength;
		return [];
	}
}

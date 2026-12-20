import type { PropertyId } from './session.js';

// Vary only the sun layer, keeping the surrounding scene fixed.
function landscape(context: CanvasRenderingContext2D, opacity: number) {
	const sky = context.createLinearGradient(0, 0, 0, 246);
	sky.addColorStop(0, '#333672');
	sky.addColorStop(0.57, '#ef9081');
	sky.addColorStop(1, '#ffdca1');
	context.fillStyle = sky;
	context.fillRect(0, 0, 720, 246);

	context.fillStyle = '#fff8ef';
	for (let i = 1; i <= 63; i++) {
		context.fillRect((i * 167) % 719, (i * i * 13) % 80, i % 3 === 0 ? 1.4 : 0.8, 1);
	}
	context.globalAlpha = opacity / 100;
	context.fillStyle = '#fff6bc';
	context.beginPath();
	context.arc(431, 113, 71, 0, Math.PI * 2);
	context.fill();
	context.globalAlpha = 1;

	const ridges = [
		['#ae647a', 86, 138, 97, 141, 162, 125, 154, 120, 138, 88, 117],
		['#854e77', 127, 111, 142, 126, 156, 181, 147, 163, 121, 139, 119],
		['#574670', 130, 166, 151, 190, 166, 194, 170, 165, 149, 143, 132],
		['#303359', 157, 163, 196, 174, 201, 204, 192, 178, 198, 172, 155],
		['#171f38', 173, 207, 230, 211, 227, 221, 207, 216, 198, 188, 165],
	] as const;
	for (const [i, [color, start, ...heights]] of ridges.entries()) {
		context.fillStyle = color;
		context.beginPath();
		context.moveTo(0, 246);
		let from: number = start;
		for (const [index, to] of heights.entries()) {
			for (let dx = 0; dx < 72; dx++) {
				const x = index * 72 + dx;
				const y = from + (to - from) * (dx / 72);
				const edge = 3 * Math.sin(x * 0.11 + i) + 1.5 * Math.sin(x * 0.35 - i) + Math.sin(x * 1.61);
				context.lineTo(x, y + edge);
			}
			from = to;
		}
		context.lineTo(720, 246);
		context.closePath();
		context.fill();
	}
}

// Deterministic sample peaks, scaled by the linear amplitude corresponding to the gain.
function waveform(context: CanvasRenderingContext2D, gain: number) {
	const scale = 10 ** (gain / 20);
	context.fillStyle = '#162439';
	context.fillRect(0, 0, 720, 246);
	context.fillStyle = '#2c4056';
	for (let x = 0; x < 720; x += 36) context.fillRect(x, 0, 1, 246);
	for (let y = 15; y <= 231; y += 36) context.fillRect(0, y, 720, 1);
	for (let x = 2; x < 720; x += 4) {
		const envelope = 0.54 + 0.24 * Math.sin(x * 0.047) + 0.18 * Math.sin(x * 0.014);
		const peak = envelope * (0.72 + Math.sin(x * 0.852) * 0.35) * scale;
		const height = Math.max(1, 108 * Math.min(peak, 1));
		context.fillStyle = peak > 1 ? '#ffb985' : '#74e5d4';
		context.fillRect(x, 123 - height, 2.5, 2 * height);
	}
}

export function drawPreview(canvas: HTMLCanvasElement, id: PropertyId, value: number) {
	const ctx = canvas.getContext('2d');
	if (!ctx) return;
	ctx.setTransform(2, 0, 0, 2, 0, 0);
	if (id === 'gain') waveform(ctx, value);
	else landscape(ctx, value);
}

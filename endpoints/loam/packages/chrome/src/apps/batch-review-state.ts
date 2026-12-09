/**
 * @fileoverview Pure state machine for `loam-batch-review` (Mail step F9, sections 4.1–4.7).
 * Holds copy-scoped selection, part planning, preview sizing, approval digest, between-parts
 * stepping, and all 11 outcome rows of section 4.5 with zero DOM dependency.
 */

import type {
	BatchItemV1,
	BatchNoticeV1,
	BatchOutcomeV1,
	BatchPreviewV1,
	BatchV1,
} from '@lushly-dev/loam-sdk';
import {
	type ApprovalDigestV1,
	approvalDigestMatches,
	computeApprovalDigest,
	estimatePartCount,
	formatTime,
	isNewerRead,
	MAX_PREVIEW_ATTEMPTS,
	planPartSize,
	SLOT_DECLINE_WINDOW_MS,
	sameIds,
	sizePartFromPreview,
} from './batch-review-plan.js';

export type BatchReviewPhase =
	| 'loading'
	| 'empty'
	| 'review'
	| 'running'
	| 'waiting'
	| 'paused'
	| 'declined'
	| 'changed'
	| 'partly-done'
	| 'done'
	| 'invalid';

export interface PartRecord {
	readonly part: number;
	ids: (number | string)[];
	status:
		| 'previewing'
		| 'asking'
		| 'done'
		| 'waiting'
		| 'declined'
		| 'partial'
		| 'paused'
		| 'stopped';
}

export interface WaitingState {
	readonly part: number;
	readonly revision: number;
	readonly ids: readonly (number | string)[];
	readonly notification?: string;
	readonly expiresAt?: number;
}

interface ActivePartFlight {
	readonly part: number;
	ids: (number | string)[];
	readonly copy: string | number;
	revision: number;
	stage: 'previewing' | 'acting' | 'paused';
	previewAttempts: number;
	retriedTooLarge: boolean;
	firedAt?: number;
	doneOutcomeAt?: number;
	settledBatch?: BatchV1;
}

export interface BatchReviewHost {
	emit(name: string, detail: Record<string, unknown>): void;
	onChange(): void;
	now(): number;
}

function isItemSettled(item: BatchItemV1 | undefined): boolean {
	if (!item) return false;
	return item.state === 'done' || item.state === 'failed' || item.state === 'unknown';
}

export class BatchReviewController {
	readonly #host: BatchReviewHost;

	batch: BatchV1 | null = null;
	loading = false;
	staleAt: number | null = null;
	blocked: string | null = null;
	previews: readonly BatchPreviewV1[] = [];

	chosen = new Set<number | string>();
	phase: BatchReviewPhase = 'empty';
	statusText = '';
	alertText = '';
	alertTone: BatchNoticeV1['tone'] = 'danger';
	parts: PartRecord[] = [];
	waiting: WaitingState | null = null;
	declinedUntil: number | null = null;
	declinedRevision: number | null = null;
	declinedAt: number | null = null;
	pauseReason: 'busy' | 'blocked' | 'stale' | null = null;
	invalidReason: string | null = null;
	hadPartProgress = false;
	stopAfterCurrent = false;

	#approvalDigest: ApprovalDigestV1 | null = null;
	#firedIds = new Set<number | string>();
	#flight: ActivePartFlight | null = null;
	#nextPartNumber = 1;
	#starting = false;
	#stalePreviews = new WeakSet<BatchPreviewV1>();
	#declineTimer: ReturnType<typeof setTimeout> | null = null;
	#waitingTimer: ReturnType<typeof setTimeout> | null = null;
	#processedOutcomes = new Set<string>();
	#pendingCopyOutcomes = new Map<string | number, BatchOutcomeV1>();

	constructor(host: BatchReviewHost) {
		this.#host = host;
	}

	dispose(): void {
		this.#clearTimers();
	}

	#clearTimers(): void {
		if (this.#declineTimer !== null) {
			clearTimeout(this.#declineTimer);
			this.#declineTimer = null;
		}
		if (this.#waitingTimer !== null) {
			clearTimeout(this.#waitingTimer);
			this.#waitingTimer = null;
		}
	}

	get isRunning(): boolean {
		return this.phase === 'running';
	}

	get nextPartNumber(): number {
		return this.#nextPartNumber;
	}

	get inDeclineWindow(): boolean {
		return this.declinedUntil !== null && this.#host.now() < this.declinedUntil;
	}

	orderedChosenIds(): (number | string)[] {
		const batch = this.batch;
		if (!batch) return [];
		return [...batch.items]
			.filter((item) => this.chosen.has(item.id) && item.choosable && !this.#firedIds.has(item.id))
			.sort((a, b) => a.order - b.order)
			.map((item) => item.id);
	}

	setLoading(loading: boolean): void {
		this.loading = loading;
		if (loading && !this.batch) {
			this.phase = 'loading';
		} else if (!loading && !this.batch) {
			this.phase = 'empty';
		}
		this.#host.onChange();
	}

	setBatch(next: BatchV1 | null): boolean {
		if (next === null) {
			this.#resetForCopy(null);
			this.batch = null;
			this.phase = this.loading ? 'loading' : 'empty';
			this.#host.onChange();
			return true;
		}

		if (this.batch !== null && this.batch.copy === next.copy) {
			if (!isNewerRead(this.batch, next)) {
				return false;
			}
		}

		const isNewCopy = this.batch === null || this.batch.copy !== next.copy;
		if (isNewCopy) {
			this.#resetForCopy(next.copy);
			this.batch = next;
			for (const item of next.items) {
				if (item.choosable && item.state === 'ready') {
					this.chosen.add(item.id);
				}
			}
			const pending = this.#pendingCopyOutcomes.get(next.copy);
			if (pending) {
				this.#pendingCopyOutcomes.delete(next.copy);
				this.#applyOutcome(pending);
			}
		} else {
			const prevStates = new Map<number | string, BatchItemV1['state']>();
			for (const item of this.batch?.items ?? []) prevStates.set(item.id, item.state);
			this.batch = next;
			const byId = new Map<number | string, BatchItemV1>();
			for (const item of next.items) byId.set(item.id, item);
			for (const id of [...this.chosen]) {
				const item = byId.get(id);
				const becameFailed = item?.state === 'failed' && prevStates.get(id) !== 'failed';
				if (
					!item?.choosable ||
					item.state === 'done' ||
					item.state === 'sending' ||
					item.state === 'unknown' ||
					becameFailed
				) {
					this.chosen.delete(id);
				}
			}

			if (this.declinedRevision !== null && next.revision > this.declinedRevision) {
				this.#clearDeclineWindow();
			}

			if (this.waiting && next.revision > this.waiting.revision) {
				const waitingIds = this.waiting.ids;
				const waitingPart = this.waiting.part;
				this.#clearWaiting();
				this.#stopPlan();
				const allSettled = waitingIds.every((id) => isItemSettled(byId.get(id)));
				if (allSettled) {
					this.#setPartStatus(waitingPart, 'done');
					this.hadPartProgress = true;
					this.phase = this.orderedChosenIds().length === 0 ? 'done' : 'partly-done';
					this.statusText = '';
				} else {
					this.#setPartStatus(waitingPart, 'stopped');
					this.phase = this.hadPartProgress ? 'partly-done' : 'review';
					this.statusText = `This batch changed while a ${next.verbs.act.toLowerCase()} was waiting. Review it again.`;
				}
			}

			if (
				this.phase === 'paused' &&
				this.pauseReason === null &&
				this.#flight &&
				this.#flight.stage === 'acting'
			) {
				const moved = this.#flight.ids.every((id) => isItemSettled(byId.get(id)));
				if (moved) {
					const part = this.#flight.part;
					this.#setPartStatus(part, 'done');
					this.#stopPlan();
					this.hadPartProgress = true;
					this.phase = this.orderedChosenIds().length === 0 ? 'done' : 'partly-done';
					this.statusText = '';
				}
			}

			if (this.#flight && this.#flight.stage === 'acting') {
				void this.#checkBetweenParts(next);
			}

			if (
				this.#flight &&
				this.#flight.stage === 'previewing' &&
				next.revision !== this.#flight.revision &&
				this.phase === 'running'
			) {
				void this.#handlePreviewRevisionMove(next);
			}
		}

		if (this.batch.items.length === 0) {
			this.phase = 'empty';
		} else if (this.phase === 'loading' || this.phase === 'empty') {
			this.phase = 'review';
		}

		if (
			this.previews.length > 0 &&
			this.phase === 'running' &&
			!this.blocked &&
			this.#flight?.stage === 'previewing' &&
			this.#flight.revision === this.batch.revision
		) {
			this.#checkPreviews();
		}

		this.#host.onChange();
		return true;
	}

	setStaleAt(staleAt: number | null): void {
		this.staleAt = staleAt;
		if (
			staleAt !== null &&
			this.#flight &&
			this.#flight.stage === 'acting' &&
			this.#flight.doneOutcomeAt !== undefined &&
			staleAt >= this.#flight.doneOutcomeAt
		) {
			this.phase = 'paused';
			this.pauseReason = 'stale';
			const verb = this.batch?.verbs.act.toLowerCase() ?? 'send';
			this.statusText = `Couldn't refresh at ${formatTime(staleAt)}. Check again to ${verb} the rest`;
		}
		this.#host.onChange();
	}

	setBlocked(blocked: string | null): void {
		this.blocked = blocked;
		if (blocked && this.phase === 'running' && this.#flight?.stage === 'previewing') {
			this.phase = 'paused';
			this.pauseReason = 'blocked';
			this.statusText = blocked;
		} else if (!blocked && this.pauseReason === 'blocked' && this.phase === 'paused') {
			void this.#resumeAfterBlocked();
		}
		this.#host.onChange();
	}

	setPreviews(previews: readonly BatchPreviewV1[]): void {
		this.previews = previews;
		if (this.phase === 'running' && !this.blocked && this.#flight?.stage === 'previewing') {
			this.#checkPreviews();
		}
	}

	setOutcomes(outcomes: readonly BatchOutcomeV1[]): void {
		for (const outcome of outcomes) {
			const key = `${String(outcome.copy)}|${outcome.part}|${outcome.at}|${outcome.kind}`;
			if (this.#processedOutcomes.has(key)) continue;
			this.#processedOutcomes.add(key);

			if (!this.batch || outcome.copy !== this.batch.copy) {
				this.#pendingCopyOutcomes.set(outcome.copy, outcome);
				continue;
			}
			this.#applyOutcome(outcome);
		}
		this.#host.onChange();
	}

	#stopPlan(): void {
		this.#clearWaiting();
		this.#flight = null;
		this.#firedIds.clear();
		this.#approvalDigest = null;
		this.pauseReason = null;
		this.stopAfterCurrent = false;
	}

	#emitPreview(batch: BatchV1, flight: ActivePartFlight): void {
		for (const preview of this.previews) this.#stalePreviews.add(preview);
		this.#host.emit('batch-review-preview', {
			copy: batch.copy,
			revision: flight.revision,
			part: flight.part,
			ids: [...flight.ids],
		});
	}

	#resetForCopy(nextCopy: string | number | null): void {
		this.#clearTimers();
		this.chosen.clear();
		this.#stopPlan();
		this.parts = [];
		this.#nextPartNumber = 1;
		this.#starting = false;
		this.#stalePreviews = new WeakSet<BatchPreviewV1>();
		this.waiting = null;
		this.declinedUntil = null;
		this.declinedRevision = null;
		this.declinedAt = null;
		this.invalidReason = null;
		this.hadPartProgress = false;
		this.statusText = '';
		this.alertText = '';
		this.alertTone = 'danger';
		this.phase = nextCopy === null ? (this.loading ? 'loading' : 'empty') : 'review';
		for (const copy of [...this.#pendingCopyOutcomes.keys()]) {
			if (copy !== nextCopy) this.#pendingCopyOutcomes.delete(copy);
		}
	}

	#clearDeclineWindow(): void {
		if (this.#declineTimer !== null) {
			clearTimeout(this.#declineTimer);
			this.#declineTimer = null;
		}
		this.declinedUntil = null;
		this.declinedRevision = null;
		this.declinedAt = null;
		if (this.phase === 'declined') {
			this.phase = this.hadPartProgress ? 'partly-done' : 'review';
		}
	}

	#clearWaiting(): void {
		if (this.#waitingTimer !== null) {
			clearTimeout(this.#waitingTimer);
			this.#waitingTimer = null;
		}
		this.waiting = null;
	}

	get primaryDisabled(): boolean {
		if (!this.batch) return true;
		if (this.blocked) return true;
		if (this.inDeclineWindow) return true;
		if (this.#starting) return true;
		if (this.phase === 'running' || this.phase === 'waiting') return true;
		if (this.#flight?.stage === 'acting') return true;
		if (this.phase === 'paused' && this.pauseReason !== 'busy') return true;
		return this.orderedChosenIds().length === 0;
	}

	async start(): Promise<void> {
		if (this.primaryDisabled || !this.batch) return;
		const batch = this.batch;
		const chosen = this.orderedChosenIds();
		if (chosen.length === 0) return;

		this.#starting = true;
		try {
			const digest = await computeApprovalDigest(batch, new Set(chosen));
			if (this.batch !== batch || this.blocked) return;

			this.alertText = '';
			this.alertTone = 'danger';
			this.statusText = '';
			this.invalidReason = null;
			this.pauseReason = null;
			this.stopAfterCurrent = false;
			this.#flight = null;
			this.#firedIds.clear();
			this.#approvalDigest = digest;
			this.phase = 'running';
			this.#startNextPart(batch, chosen);
			this.#host.onChange();
		} finally {
			this.#starting = false;
		}
	}

	#startNextPart(batch: BatchV1, remaining: (number | string)[]): void {
		if (remaining.length === 0) {
			this.#stopPlan();
			this.phase = 'done';
			this.#host.onChange();
			return;
		}
		const doneCount = batch.items.filter((item) => item.state === 'done').length;
		const count = planPartSize(batch.ceiling, doneCount, remaining.length);
		const ids = remaining.slice(0, count);
		const part = this.#nextPartNumber++;

		if (batch.ceiling === null) {
			const firedAt = this.#host.now();
			for (const id of ids) this.#firedIds.add(id);
			this.#flight = {
				part,
				ids,
				copy: batch.copy,
				revision: batch.revision,
				stage: 'acting',
				previewAttempts: 0,
				retriedTooLarge: false,
				firedAt,
			};
			this.parts.push({ part, ids: [...ids], status: 'asking' });
			this.#host.emit('batch-review-act', {
				copy: batch.copy,
				revision: batch.revision,
				part,
				ids: [...ids],
			});
			return;
		}

		this.#flight = {
			part,
			ids,
			copy: batch.copy,
			revision: batch.revision,
			stage: 'previewing',
			previewAttempts: 1,
			retriedTooLarge: false,
		};
		this.parts.push({ part, ids: [...ids], status: 'previewing' });
		this.#emitPreview(batch, this.#flight);
	}

	async #handlePreviewRevisionMove(next: BatchV1): Promise<void> {
		const flight = this.#flight;
		if (flight?.stage !== 'previewing' || flight.copy !== next.copy) return;

		const remaining = this.orderedChosenIds();
		const byId = new Map<number | string, BatchItemV1>();
		for (const item of next.items) byId.set(item.id, item);
		const idsValid = flight.ids.every((id) => {
			const it = byId.get(id);
			return Boolean(it?.choosable && this.chosen.has(id) && !this.#firedIds.has(id));
		});
		const matches =
			idsValid &&
			(this.#approvalDigest
				? await approvalDigestMatches(next, this.#approvalDigest, this.#firedIds, remaining)
				: true);

		if (this.#flight !== flight || this.batch !== next || flight.stage !== 'previewing') return;

		if (!matches) {
			this.#setPartStatus(flight.part, 'stopped');
			this.#stopPlan();
			this.phase = 'changed';
			const verb = next.verbs.act.toLowerCase();
			this.statusText = `This batch changed since you reviewed it. Review it again to ${verb} the rest`;
			this.#host.onChange();
			return;
		}

		if (this.blocked) {
			this.phase = 'paused';
			this.pauseReason = 'blocked';
			this.statusText = this.blocked;
			this.#host.onChange();
			return;
		}

		flight.revision = next.revision;
		flight.previewAttempts = 1;
		this.#setPartStatus(flight.part, 'previewing');
		this.#emitPreview(next, flight);
		this.#host.onChange();
	}

	async #resumeAfterBlocked(): Promise<void> {
		if (this.#starting) return;
		const batch = this.batch;
		if (!batch || this.blocked || this.phase !== 'paused' || this.pauseReason !== 'blocked') return;
		if (this.#flight?.stage === 'acting') return;

		const remaining = this.orderedChosenIds();
		if (remaining.length === 0) {
			if (this.#flight) this.#setPartStatus(this.#flight.part, 'stopped');
			this.#stopPlan();
			this.phase = this.hadPartProgress ? 'done' : 'review';
			this.statusText = '';
			this.#host.onChange();
			return;
		}

		this.#starting = true;
		try {
			if (this.#approvalDigest) {
				const matches = await approvalDigestMatches(
					batch,
					this.#approvalDigest,
					this.#firedIds,
					remaining
				);
				if (
					this.batch !== batch ||
					this.blocked ||
					this.phase !== 'paused' ||
					this.pauseReason !== 'blocked'
				) {
					return;
				}
				if (!matches) {
					if (this.#flight) this.#setPartStatus(this.#flight.part, 'stopped');
					this.#stopPlan();
					this.phase = 'changed';
					const verb = batch.verbs.act.toLowerCase();
					this.statusText = `This batch changed since you reviewed it. Review it again to ${verb} the rest`;
					this.#host.onChange();
					return;
				}
			}

			const flight = this.#flight;
			this.pauseReason = null;
			this.phase = 'running';
			this.statusText = '';
			if (flight && flight.stage === 'previewing') {
				const byId = new Map<number | string, BatchItemV1>();
				for (const item of batch.items) byId.set(item.id, item);
				const idsValid = flight.ids.every((id) => {
					const it = byId.get(id);
					return Boolean(it?.choosable && this.chosen.has(id) && !this.#firedIds.has(id));
				});
				if (!idsValid) {
					this.#setPartStatus(flight.part, 'stopped');
					this.#stopPlan();
					this.phase = 'changed';
					const verb = batch.verbs.act.toLowerCase();
					this.statusText = `This batch changed since you reviewed it. Review it again to ${verb} the rest`;
					this.#host.onChange();
					return;
				}
				if (flight.revision !== batch.revision) {
					flight.revision = batch.revision;
					flight.previewAttempts = 1;
					this.#setPartStatus(flight.part, 'previewing');
					this.#emitPreview(batch, flight);
				} else {
					this.#checkPreviews();
				}
			} else {
				this.#startNextPart(batch, remaining);
			}
			this.#host.onChange();
		} finally {
			this.#starting = false;
		}
	}

	#checkPreviews(): void {
		if (this.phase !== 'running' || this.blocked) return;
		const flight = this.#flight;
		const batch = this.batch;
		if (flight?.stage !== 'previewing' || !batch) return;
		if (flight.copy !== batch.copy) return;

		let matching: BatchPreviewV1 | undefined;
		for (let i = this.previews.length - 1; i >= 0; i -= 1) {
			const candidate = this.previews[i] as BatchPreviewV1;
			if (this.#stalePreviews.has(candidate)) continue;
			if (
				candidate.part === flight.part &&
				candidate.copy === flight.copy &&
				sameIds(candidate.ids, flight.ids)
			) {
				if ('revision' in candidate && candidate.revision < flight.revision) {
					this.#stalePreviews.add(candidate);
					continue;
				}
				matching = candidate;
				break;
			}
		}
		if (!matching) return;
		this.#stalePreviews.add(matching);

		if ('refused' in matching) {
			this.#setPartStatus(flight.part, 'stopped');
			this.#stopPlan();
			if (matching.kind === 'changed') {
				this.phase = 'changed';
				this.statusText = 'This changed since you looked';
			} else {
				this.phase = this.hadPartProgress ? 'partly-done' : 'review';
				this.alertText = matching.refused.text;
				this.alertTone = matching.refused.tone;
			}
			this.#host.onChange();
			return;
		}

		if (matching.revision < flight.revision) {
			return;
		}
		if (matching.revision !== flight.revision || matching.revision !== batch.revision) {
			this.#setPartStatus(flight.part, 'stopped');
			this.#stopPlan();
			this.phase = 'changed';
			this.statusText = 'This changed since you looked';
			this.#host.onChange();
			return;
		}

		if (batch.ceiling !== null) {
			const sized = sizePartFromPreview(matching.raw, batch.ceiling);
			if (sized.kind === 'single-too-large') {
				const itemId = flight.ids[0];
				const item = batch.items.find((it) => it.id === itemId);
				if (itemId !== undefined) this.chosen.delete(itemId);
				const label = item ? item.title.text : `This ${batch.verbs.item}`;
				this.invalidReason = `${label} is too long for Loam to show whole to confirm it. Shorten it or your shared text, then check again`;
				this.#setPartStatus(flight.part, 'stopped');
				this.#stopPlan();
				this.phase = 'invalid';
				this.alertText = this.invalidReason;
				this.alertTone = 'danger';
				this.#host.onChange();
				return;
			}
			if (sized.kind === 'shrink') {
				if (flight.previewAttempts >= MAX_PREVIEW_ATTEMPTS) {
					this.invalidReason = `Could not fit a part within Loam's confirmation ceiling after ${MAX_PREVIEW_ATTEMPTS} previews. Choose fewer ${batch.verbs.items} or shorten their text`;
					this.#setPartStatus(flight.part, 'stopped');
					this.#stopPlan();
					this.phase = 'invalid';
					this.alertText = this.invalidReason;
					this.alertTone = 'danger';
					this.#host.onChange();
					return;
				}
				flight.ids = flight.ids.slice(0, sized.count);
				flight.previewAttempts += 1;
				const rec = this.parts.find((p) => p.part === flight.part);
				if (rec) {
					rec.ids = [...flight.ids];
					rec.status = 'previewing';
				}
				this.#emitPreview(batch, flight);
				this.#host.onChange();
				return;
			}
		}

		flight.stage = 'acting';
		flight.firedAt = this.#host.now();
		for (const id of flight.ids) this.#firedIds.add(id);
		this.#setPartStatus(flight.part, 'asking');

		const remaining = this.orderedChosenIds().length + flight.ids.length;
		const doneCount = batch.items.filter((item) => item.state === 'done').length;
		const totalEst = this.parts.length - 1 + estimatePartCount(batch.ceiling, doneCount, remaining);
		const actLower = batch.verbs.act.toLowerCase();
		const countLabel =
			flight.ids.length === 1
				? `1 ${batch.verbs.item}`
				: `${flight.ids.length} ${batch.verbs.items}`;
		this.statusText = `Loam asks you about ${actLower} ${flight.part} of about ${totalEst}, ${countLabel}`;

		this.#host.emit('batch-review-act', {
			copy: batch.copy,
			revision: batch.revision,
			part: flight.part,
			ids: [...flight.ids],
		});
		this.#host.onChange();
	}

	#applyOutcome(outcome: BatchOutcomeV1): void {
		const batch = this.batch;
		if (!batch) return;
		const flight = this.#flight && this.#flight.part === outcome.part ? this.#flight : null;

		switch (outcome.kind) {
			case 'done': {
				if (this.waiting?.part === outcome.part) this.#clearWaiting();
				this.#setPartStatus(outcome.part, 'done');
				this.hadPartProgress = true;
				if (!flight) return;
				flight.doneOutcomeAt = outcome.at;
				const candidate = flight.settledBatch ?? batch;
				void this.#checkBetweenParts(candidate);
				return;
			}
			case 'partial': {
				this.#setPartStatus(outcome.part, 'partial');
				this.#stopPlan();
				this.hadPartProgress = true;
				this.phase = 'partly-done';
				this.alertText = outcome.notice?.text ?? 'This send stopped partway through.';
				this.alertTone = outcome.notice?.tone ?? 'danger';
				this.statusText = '';
				return;
			}
			case 'unknown': {
				this.#setPartStatus(outcome.part, 'stopped');
				this.#stopPlan();
				this.phase = this.hadPartProgress ? 'partly-done' : 'review';
				this.alertText =
					outcome.notice?.text ?? 'The outcome of this send is unknown. Check before trying again.';
				this.alertTone = outcome.notice?.tone ?? 'info';
				this.statusText = '';
				return;
			}
			case 'declined': {
				this.#setPartStatus(outcome.part, 'declined');
				const wasWaiting = this.waiting;
				this.#clearWaiting();
				this.#stopPlan();
				this.phase = 'declined';
				this.statusText =
					outcome.notice?.text ??
					`Loam reported at ${formatTime(outcome.at)} that this ${batch.verbs.act.toLowerCase()} was declined. Nothing was ${batch.verbs.done.toLowerCase()}`;
				this.alertText = '';
				const until =
					outcome.expiresAt ?? wasWaiting?.expiresAt ?? outcome.at + SLOT_DECLINE_WINDOW_MS;
				this.declinedAt = outcome.at;
				this.declinedUntil = until;
				this.declinedRevision = outcome.revision;
				const delay = Math.max(0, until - this.#host.now());
				if (this.#declineTimer !== null) clearTimeout(this.#declineTimer);
				this.#declineTimer = setTimeout(() => {
					this.#clearDeclineWindow();
					this.#host.onChange();
				}, delay);
				return;
			}
			case 'waiting': {
				this.#setPartStatus(outcome.part, 'waiting');
				this.#clearWaiting();
				this.waiting = {
					part: outcome.part,
					revision: outcome.revision,
					ids: [...outcome.ids],
					notification: outcome.notification,
					expiresAt: outcome.expiresAt,
				};
				this.phase = 'waiting';
				this.statusText =
					"A send is waiting for your answer in Loam. It goes only if this batch hasn't changed";
				this.alertText = '';
				if (outcome.expiresAt !== undefined) {
					const delay = Math.max(0, outcome.expiresAt - this.#host.now());
					this.#waitingTimer = setTimeout(() => {
						this.#clearWaiting();
						this.#setPartStatus(outcome.part, 'stopped');
						this.#stopPlan();
						this.phase = this.hadPartProgress ? 'partly-done' : 'review';
						this.statusText = 'The waiting confirmation expired. Check again.';
						this.#host.onChange();
					}, delay);
				}
				return;
			}
			case 'asking': {
				if (this.waiting?.part === outcome.part) this.#clearWaiting();
				this.#setPartStatus(outcome.part, 'asking');
				this.phase = 'paused';
				this.pauseReason = null;
				this.statusText = 'Answer it in Loam';
				return;
			}
			case 'busy': {
				if (this.waiting?.part === outcome.part) this.#clearWaiting();
				this.#setPartStatus(outcome.part, 'paused');
				if (flight) flight.stage = 'paused';
				for (const id of outcome.ids) this.#firedIds.delete(id);
				this.phase = 'paused';
				this.pauseReason = 'busy';
				this.statusText =
					outcome.notice?.text ??
					`Loam couldn't ask you at ${formatTime(outcome.at)}. Nothing was ${batch.verbs.done.toLowerCase()}`;
				return;
			}
			case 'too-large': {
				if (this.waiting?.part === outcome.part) this.#clearWaiting();
				if (flight && !flight.retriedTooLarge) {
					flight.retriedTooLarge = true;
					flight.revision = batch.revision;
					flight.stage = 'previewing';
					flight.previewAttempts = 1;
					for (const id of flight.ids) this.#firedIds.delete(id);
					this.#setPartStatus(flight.part, 'previewing');
					this.#emitPreview(batch, flight);
					return;
				}
				this.invalidReason = `This part is past Loam's confirmation ceiling. Choose fewer ${batch.verbs.items} or shorten their text`;
				this.#setPartStatus(outcome.part, 'stopped');
				this.#stopPlan();
				this.phase = 'invalid';
				this.alertText = this.invalidReason;
				this.alertTone = 'danger';
				return;
			}
			case 'changed': {
				this.#setPartStatus(outcome.part, 'stopped');
				this.#stopPlan();
				this.phase = 'changed';
				this.statusText = 'This changed since you looked';
				this.alertText = '';
				return;
			}
			case 'lost': {
				this.#setPartStatus(outcome.part, 'stopped');
				this.#stopPlan();
				this.phase = this.hadPartProgress ? 'partly-done' : 'review';
				this.alertText =
					outcome.notice?.text ?? 'The answer was lost. Check what happened before trying again.';
				this.alertTone = outcome.notice?.tone ?? 'info';
				this.statusText = '';
				return;
			}
			case 'refused': {
				this.#setPartStatus(outcome.part, 'stopped');
				this.#stopPlan();
				this.phase = this.hadPartProgress ? 'partly-done' : 'review';
				this.alertText = outcome.notice?.text ?? 'The action was refused.';
				this.alertTone = outcome.notice?.tone ?? 'danger';
				this.statusText = '';
				return;
			}
		}
	}

	async #checkBetweenParts(candidate: BatchV1): Promise<void> {
		const flight = this.#flight;
		if (flight?.stage !== 'acting' || flight.firedAt === undefined) return;
		if (candidate.copy !== flight.copy) return;
		if (candidate.readAt < flight.firedAt) return;

		const byId = new Map<number | string, BatchItemV1>();
		for (const item of candidate.items) byId.set(item.id, item);

		const allSettled = flight.ids.every((id) => isItemSettled(byId.get(id)));

		if (flight.doneOutcomeAt === undefined) {
			if (allSettled) flight.settledBatch = candidate;
			return;
		}

		if (!allSettled) {
			if (candidate.readAt < flight.doneOutcomeAt) return;
			const anyReady = flight.ids.some((id) => byId.get(id)?.state === 'ready');
			if (anyReady) {
				this.#stopPlan();
				this.phase = 'partly-done';
				const actLower = candidate.verbs.act.toLowerCase();
				this.statusText = `The read at ${formatTime(candidate.readAt)} still shows ${candidate.verbs.items} of this ${actLower} unsent. Check again`;
				this.#host.onChange();
			}
			return;
		}

		const stopAfter = this.stopAfterCurrent;
		this.#flight = null;
		this.pauseReason = null;

		const remaining = this.orderedChosenIds();
		if (stopAfter) {
			this.#stopPlan();
			this.phase = remaining.length === 0 ? 'done' : 'partly-done';
			this.statusText = '';
			this.#host.onChange();
			return;
		}

		if (remaining.length === 0) {
			this.#stopPlan();
			this.phase = 'done';
			this.statusText = '';
			this.#host.onChange();
			return;
		}

		if (this.blocked) {
			this.phase = 'paused';
			this.pauseReason = 'blocked';
			this.statusText = this.blocked;
			this.#host.onChange();
			return;
		}

		let activeCandidate = candidate;
		let activeRemaining = remaining;
		while (this.#approvalDigest) {
			const checked = activeCandidate;
			const matches = await approvalDigestMatches(
				checked,
				this.#approvalDigest,
				this.#firedIds,
				activeRemaining
			);
			if (this.batch?.copy !== checked.copy) return;
			if (this.batch !== checked) {
				activeCandidate = this.batch;
				activeRemaining = this.orderedChosenIds();
				if (activeRemaining.length === 0) {
					this.#stopPlan();
					this.phase = 'done';
					this.statusText = '';
					this.#host.onChange();
					return;
				}
				continue;
			}
			if (!matches) {
				this.#stopPlan();
				this.phase = 'changed';
				const verb = checked.verbs.act.toLowerCase();
				this.statusText = `This batch changed since you reviewed it. Review it again to ${verb} the rest`;
				this.#host.onChange();
				return;
			}
			break;
		}

		if (this.blocked) {
			this.phase = 'paused';
			this.pauseReason = 'blocked';
			this.statusText = this.blocked;
			this.#host.onChange();
			return;
		}

		this.phase = 'running';
		this.statusText = '';
		this.#startNextPart(activeCandidate, activeRemaining);
		this.#host.onChange();
	}

	#setPartStatus(part: number, status: PartRecord['status']): void {
		const rec = this.parts.find((p) => p.part === part);
		if (rec) rec.status = status;
	}

	recheck(): void {
		if (!this.batch) return;
		this.#host.emit('batch-review-recheck', { copy: this.batch.copy });
	}

	chooseAllReady(): void {
		if (!this.batch || this.phase === 'running' || this.phase === 'waiting') return;
		for (const item of this.batch.items) {
			if (item.choosable && item.state === 'ready') {
				this.chosen.add(item.id);
			}
		}
		this.#host.emit('batch-review-choose', {
			copy: this.batch.copy,
			ids: this.orderedChosenIds(),
		});
		this.#host.onChange();
	}

	clearChosen(): void {
		if (!this.batch || this.phase === 'running' || this.phase === 'waiting') return;
		this.chosen.clear();
		this.#host.emit('batch-review-choose', {
			copy: this.batch.copy,
			ids: [],
		});
		this.#host.onChange();
	}

	stopAfter(): void {
		if (this.phase !== 'running' || !this.#flight) return;
		this.stopAfterCurrent = true;
		const verb = this.batch?.verbs.act.toLowerCase() ?? 'send';
		this.statusText = `Will stop after this ${verb}.`;
		this.#host.onChange();
	}

	withdraw(): void {
		if (!this.batch || !this.waiting) return;
		this.#host.emit('batch-review-withdraw', {
			copy: this.batch.copy,
			part: this.waiting.part,
			...(this.waiting.notification !== undefined
				? { notification: this.waiting.notification }
				: {}),
		});
	}

	async continuePlan(): Promise<void> {
		const batch = this.batch;
		if (
			!batch ||
			this.phase !== 'paused' ||
			this.pauseReason !== 'busy' ||
			!this.#flight ||
			this.blocked ||
			this.#starting
		) {
			return;
		}

		const flight = this.#flight;
		const remaining = this.orderedChosenIds();
		const byId = new Map<number | string, BatchItemV1>();
		for (const item of batch.items) byId.set(item.id, item);
		const idsValid = flight.ids.every((id) => {
			const it = byId.get(id);
			return Boolean(it?.choosable && this.chosen.has(id) && !this.#firedIds.has(id));
		});

		this.#starting = true;
		try {
			const matches =
				idsValid &&
				(this.#approvalDigest
					? await approvalDigestMatches(batch, this.#approvalDigest, this.#firedIds, remaining)
					: true);

			if (
				this.batch !== batch ||
				this.phase !== 'paused' ||
				this.pauseReason !== 'busy' ||
				this.#flight !== flight ||
				this.blocked
			) {
				return;
			}

			if (!matches) {
				this.#setPartStatus(flight.part, 'stopped');
				this.#stopPlan();
				this.phase = 'changed';
				const verb = batch.verbs.act.toLowerCase();
				this.statusText = `This batch changed since you reviewed it. Review it again to ${verb} the rest`;
				this.#host.onChange();
				return;
			}

			this.pauseReason = null;
			this.phase = 'running';
			flight.revision = batch.revision;
			flight.stage = 'previewing';
			flight.previewAttempts = 1;
			this.#setPartStatus(flight.part, 'previewing');
			this.#emitPreview(batch, flight);
			this.#host.onChange();
		} finally {
			this.#starting = false;
		}
	}
}

/**
 * @fileoverview Data contract for `loam-batch-review` (Mail step F9, section 4.1).
 * Every value is plain JSON so the same shapes can later cross to worker views.
 */

export interface BatchVerbsV1 {
	readonly act: string;
	readonly done: string;
	readonly item: string;
	readonly items: string;
}

export interface BatchCeilingV1 {
	readonly head: number;
	readonly perItem: number;
	readonly perDone: number;
	/** JSON Pointer to the array holding one entry per item named, in the order named. */
	readonly entries: string;
}

export interface BatchFieldV1 {
	readonly key: string;
	readonly label: string;
	readonly text: string;
	readonly lines: 'one' | 'body';
	/** Where it came from, said beside it: e.g. "from mail", "from the agent", "yours". */
	readonly source: string;
}

export type BatchItemStateV1 = 'unwritten' | 'ready' | 'sending' | 'done' | 'failed' | 'unknown';

export interface BatchItemV1 {
	readonly id: number | string;
	readonly order: number;
	readonly title: BatchFieldV1;
	readonly state: BatchItemStateV1;
	readonly choosable: boolean;
	readonly why?: string;
	readonly differs: boolean;
	readonly fields: readonly BatchFieldV1[];
	readonly compareTo?: string;
	readonly before?: readonly BatchFieldV1[];
	readonly writer?: string;
	readonly warning?: string;
	readonly facts?: readonly BatchFieldV1[];
}

export interface BatchV1 {
	readonly batch: string;
	readonly copy: string | number;
	readonly revision: number;
	readonly readAt: number;
	readonly verbs: BatchVerbsV1;
	readonly irreversible: boolean;
	readonly shared: readonly BatchFieldV1[];
	readonly items: readonly BatchItemV1[];
	readonly ceiling: BatchCeilingV1 | null;
}

export interface BatchNoticeV1 {
	readonly text: string;
	readonly tone: 'info' | 'warning' | 'danger';
	readonly at: number;
}

export type BatchPreviewV1 =
	| {
			readonly part: number;
			readonly ids: readonly (number | string)[];
			readonly copy: string | number;
			readonly revision: number;
			readonly readAt: number;
			readonly raw: unknown;
			readonly items: readonly BatchFieldV1[][];
	  }
	| {
			readonly part: number;
			readonly ids: readonly (number | string)[];
			readonly copy: string | number;
			readonly refused: BatchNoticeV1;
			readonly kind: 'changed' | 'refused';
	  };

export type BatchOutcomeKindV1 =
	| 'done'
	| 'partial'
	| 'unknown'
	| 'declined'
	| 'waiting'
	| 'asking'
	| 'busy'
	| 'too-large'
	| 'changed'
	| 'lost'
	| 'refused';

export interface BatchOutcomeV1 {
	readonly part: number;
	readonly copy: string | number;
	readonly ids: readonly (number | string)[];
	readonly revision: number;
	readonly at: number;
	readonly kind: BatchOutcomeKindV1;
	readonly notice?: BatchNoticeV1;
	readonly notification?: string;
	readonly expiresAt?: number;
}

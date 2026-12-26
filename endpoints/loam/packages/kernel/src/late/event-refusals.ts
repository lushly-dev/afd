/**
 * @fileoverview What `event-list` and `event-ack` refuse a caller (phase 5 specification, 9.2; phase 7 specification,
 * 13.2 and 13.4), in the late chunk with `events.ts`.
 */

import { kernelFailure } from '../errors.js';

export const noEventsGrant = () =>
	kernelFailure(
		'GRANT_REQUIRED',
		'This app holds no events grant',
		"Ask the deployer to add the 'events' grant to this app's manifest"
	);

export const expiredCursor = () =>
	kernelFailure(
		'EVENT_CURSOR_EXPIRED',
		'The events after this cursor are no longer kept',
		'Read the current state again, then call event-list with no since for a new cursor',
		{ retryable: false }
	);

/** `event-ack`, and `event-list`'s `since: 'acked'` or `consumer`, from a person or an agent (13.4). */
export const appOnly = () =>
	kernelFailure(
		'EVENT_ACK_APP_ONLY',
		"Only an app's own code keeps an event cursor",
		'Read events with event-list { since }'
	);

/** A hosted lane keeps no bus until phase 5's milestone C serves the stream (13.2, D232). */
export const streamUnavailable = () =>
	kernelFailure(
		'EVENT_STREAM_UNAVAILABLE',
		'This lane keeps no event stream yet, so it keeps no event cursor',
		"Keep the cursor in the app's store"
	);

export const invalidCursor = () =>
	kernelFailure(
		'EVENT_CURSOR_INVALID',
		'That cursor is not one event-list gave',
		'Pass the cursor event-list returned, or omit since for the latest',
		{ retryable: false }
	);

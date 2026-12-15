/**
 * @fileoverview The shell overlay owner and toast cap, in a module of their own, so first paint can
 * name them without the overlay store, which loads with the late commands (phase 2 specification,
 * 2.4).
 */

/** The owner of an overlay a person or an agent opened. */
export const SHELL_OWNER = 'shell';

/** Most toasts on screen; a further one dismisses the oldest. */
export const TOAST_CAP = 5;

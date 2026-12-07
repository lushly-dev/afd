/**
 * @fileoverview The `worker` chunk: what a worker app adds to a page (phase 7 specification, 3.2 to 3.4), loaded from
 * the `view` chunk only when a worker app's view opens or its handlers are first called, so a shell with no worker app
 * loads none of it (14.1).
 */

export { openHandlerWorker } from './handler-worker.js';
export { startWorkerView } from './worker-view.js';

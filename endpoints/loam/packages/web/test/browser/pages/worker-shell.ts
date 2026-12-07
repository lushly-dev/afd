/**
 * P7-A3's shell page (phase 7 specification, 3.4): the chrome's own `openHandlerWorker`, from the `view` entry the
 * shell's ports load, so the test starts a handler worker as the kernel's `openHandlerWorker` port does.
 */
export { openHandlerWorker } from '@lushly-dev/loam-chrome/view';

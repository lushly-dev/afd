/**
 * Export Commands
 */

import { registry } from '../registry.js';
import { exportCommand } from './export.js';
import { exportRecordCommand } from './record.js';
import { exportTreeCommand } from './tree.js';

export { exportCommand } from './export.js';
export { RECORD_FILE_SUFFIX, RECORD_FORMAT, exportRecordCommand } from './record.js';
export { exportTreeCommand } from './tree.js';

/**
 * Register all export commands
 */
export function registerExportCommands(): void {
	registry.register(exportCommand);
	registry.register(exportTreeCommand);
	registry.register(exportRecordCommand);
}

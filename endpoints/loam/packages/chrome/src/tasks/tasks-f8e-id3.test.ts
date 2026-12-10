/**
 * Regression test for F8e finding ID 3: `<loam-task-panel>` Specimen fixture (`TasksPanel`)
 * exists in `chrome.specimens.ts` covering running, completed-with-result, unreadable, and
 * cancelled rows and is registered in `specimen.config.json`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CHROME_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('F8e ID 3: TasksPanel Specimen fixture', () => {
	it('exports TasksPanel covering all 4 states and registers task-panel in specimen.config.json', () => {
		const config = JSON.parse(
			readFileSync(resolve(CHROME_ROOT, 'specimens/specimen.config.json'), 'utf8')
		) as { specimens: Array<{ id: string; title: string; exportName: string; module: string }> };
		const entry = config.specimens.find((s) => s.id === 'task-panel');
		expect(entry).toEqual({
			id: 'task-panel',
			title: 'Loam/Chrome/TasksPanel',
			module: './chrome.specimens.ts',
			exportName: 'TasksPanel',
		});
		const src = readFileSync(resolve(CHROME_ROOT, 'specimens/chrome.specimens.ts'), 'utf8');
		expect(src).toContain('export const TasksPanel');
		expect(src).toContain("state: 'working'");
		expect(src).toContain("state: 'completed'");
		expect(src).toContain("state: 'unreadable'");
		expect(src).toContain("state: 'cancelled'");
	});
});

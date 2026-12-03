import { describe, expect, it } from 'vitest';
import { stdioEnvKeys } from './discover-approvals.js';

describe('a stdio mount’s environment during discovery', () => {
	it('#3947: keeps SystemDrive and ProgramData on Windows alone, as the desktop does', () => {
		for (const key of ['SystemDrive', 'ProgramData']) {
			expect(stdioEnvKeys('win32')).toContain(key);
			expect(stdioEnvKeys('linux')).not.toContain(key);
			expect(stdioEnvKeys('darwin')).not.toContain(key);
		}
		expect(stdioEnvKeys('linux')).toEqual(stdioEnvKeys('darwin'));
		expect(stdioEnvKeys('win32')).toEqual([...stdioEnvKeys('linux'), 'SystemDrive', 'ProgramData']);
	});
});

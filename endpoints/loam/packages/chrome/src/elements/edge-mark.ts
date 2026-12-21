/**
 * A short, straight mark for a positioned control's ::before. A border or inset shadow on
 * the control itself would follow its rounded corners. Shared by FAST and constructable sheets.
 */
export const edgeMark = `
	content: '';
	position: absolute;
	inset-inline-start: var(--violet-space-inline-hairline);
	inset-block: 0;
	margin-block: auto;
	inline-size: var(--violet-space-inline-hairline);
	block-size: min(50%, 100% - 2 * var(--violet-radius-control), var(--violet-type-body-line));
	background: currentColor;
	forced-color-adjust: none;
	pointer-events: none;
`;

/**
 * @fileoverview `@lushly-dev/loam-kernel/affordance`: 13.3's grading core for `@lushly-dev/loam-testing`'s
 * `gradeAffordance` (phase 7 specification, 13.3; D233), with both forms a model is shown an app's commands in: an
 * artifact's (3.7) and a deployment app's (phase 5's 4.5). The kit's entry, outside the browser's bundle.
 */

export {
	AFFORDANCE_FILE,
	AFFORDANCE_LIMITS,
	AFFORDANCE_SYSTEM,
	AFFORDANCE_THRESHOLD,
	type AffordanceGradeV1,
	type AffordanceMissV1,
	type AffordancePickV1,
	type AffordancePromptV1,
	type AffordanceReportV1,
	type AffordanceScoreV1,
	type AffordanceToolV1,
	type AffordanceUngradedV1,
	affordanceWarning,
	declaredCommands,
	deploymentAffordanceTools,
	gradeAffordanceCore,
	pickIsCorrect,
	readAffordanceFile,
} from './affordance.js';
export { artifactAffordanceTools } from './versions.js';

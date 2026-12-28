---
"@lushly-dev/afd-testing": patch
---

Fix three wrong results. `scenarioCoverage` counts an expected error once per scenario, and repeated or blank entries in `knownCommands` and `knownErrors` no longer lower the percentage. The verbose terminal report shows a step's error message, as the normal report does. `validateResult`, `assertConfidence` and `assertAiResult` reject a `NaN` confidence, and the two assertions also reject one that is not a number or is outside 0 to 1.

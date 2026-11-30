---
"@lushly-dev/specimen": minor
"@lushly-dev/specimen-afd": minor
"@lushly-dev/specimen-cli": minor
---

Pack Format 2 now holds saved copies (Patterns B5 Slice 2, #2823). `specimen-pack` writes each complete saved copy of a local pattern to `data/<library>/patterns/<pattern>/<name>.json`, carrying the source record's `revision` and `fingerprint` unchanged and the keep bases its gates gave. It lists the copy in the pattern record's `implementations`. A draft never enters the pack. A complete copy edited since it was verified blocks the build with `COPY_REVISION_STALE`, and a copy's gated keep statement with no gate case blocks it with `PATTERN_SETUP_MISSING`, as a component's does. `specimen-pack-export` now rechecks the copy records against the saved copies too. `specimen-pack-check { fingerprintsOnly: true }` (CLI `pack-check --fingerprints-only`) runs no browser: it recomputes each committed copy record's fingerprint against the manifests and returns `stale` and `changedTags`. Each `stale` entry gives the copy's file, pattern, name, the changed tags and the origin to capture it again from.

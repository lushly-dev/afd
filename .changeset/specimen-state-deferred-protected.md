---
'@lushly-dev/specimen': minor
---

The state checks no longer treat a protected field as public: a guide's `state` cannot name one (an error at load even with a plugin configured, since no plugin can make it public), and a tag whose only state candidate is protected is not asked for a declaration (#4328). The manifest's schema still lists protected fields for the other channels; `LoadedConfig` gains `protectedFields`, each tag's protected fields, which the state checks read. With a plugin configured, a state property or event the manifest lacks is still deferred when guides load, and the story contract now settles it against the schema a story of the tag reports in the page, reporting what is still missing as a `GUIDE_UNKNOWN_MEMBER` error.

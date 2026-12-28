---
"afd-spec": patch
---

The `server-card` profile's conformance table in [`spec/server-card.md`](https://github.com/lushly-dev/afd/blob/main/spec/server-card.md#conformance) now lists TypeScript (`packages/server/src/server-card-vectors.test.ts`) and Python (`python/tests/test_server_card_vectors.py`) as implemented beside Rust, each passing every vector in `spec/vectors/server-card.json`; under uvicorn with httptools, Python cannot compare an absolute-form target's authority with `Host`, because that server passes only the target's path (#4955).

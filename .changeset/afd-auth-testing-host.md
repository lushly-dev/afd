---
"@lushly-dev/afd-auth": minor
---

Add the Node-only `@lushly-dev/afd-auth/testing` subpath (`allocateLoopbackPort`, `startTestHostChild`, `stopTestHostChild`, `startManagedTestHost`, `openTestSqliteDatabase`, `listenTestHttpServer`, `runTestHostChild`) so Better Auth test hosts share one child-process, scratch-directory, loopback-port, SQLite WAL/FK and HTTP/HTTPS server lifecycle without pulling Node modules into browser entries (`openTestSqliteDatabase` loads `node:sqlite` lazily for Node 22.13+ / 24+, while the other helpers run on Node 22.12+) (#2776).

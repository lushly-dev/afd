# Test-only loopback TLS fixture

Self-signed EC P-256 certificate and key for `src/testing/index.test.ts`, which tests HTTPS
listening and shutdown in `listenTestHttpServer` without shelling out to an external `openssl`
binary. They protect nothing and are not published (`package.json` ships only `dist` and
`README.md`). Made valid for 100 years with:

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 36500 \
  -subj "/CN=afd-auth-test-server" -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" \
  -keyout server.key.pem -out server.cert.pem
```

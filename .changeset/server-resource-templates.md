---
"@lushly-dev/afd-server": minor
---

A `ResourceProvider` takes `templates`, RFC 6570 URI templates that `resources/templates/list` answers, so a client can learn the form of the URIs the provider reads without listing each one (#4892). They are checked when the server is built, which throws naming the template that breaks a rule, and every caller sees the same ones. `ResourceTemplate` is exported.

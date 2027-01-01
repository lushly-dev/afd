# Files in Mail drafts and replies

- Date: 2027-01-01
- Area: phase 5, bus, copilot and mounted servers
- Branch: `t3/ready-lushly-dev-afd-6441` for [#6441](https://github.com/lushly-dev/afd/issues/6441)

A person can attach and remove a file in a message or reply. The send question lists
file details. Mail checks the encoded message size before upload and verifies the bytes
by hash when handing them to the provider. Reply sets take no files.

On January 1 the Mail app tests and the engine's send tests passed with synthetic data.
The scripted SMTP server received the complete file across several upload windows.

# Security policy

LonoSync encrypts vault contents on the device. The server must never be able to read note contents, file names, passwords or keys.

## Reporting a vulnerability

Please do **not** report security problems in public issues, pull requests or discussions. Send a report by email to **contact@lonoxx.me** instead, with:

- the affected version (and of the server, if relevant)
- a description of the problem and its impact
- steps to reproduce or a proof of concept
- whether and how you would like to be credited

You will get an answer within a few days. Please give us reasonable time to release a fix before you publish details.

## Scope

Anything that weakens the encryption is in scope, for example key handling on the device, path handling when writing received files, configuration sync and share links.

## Supported versions

Only the latest release receives security fixes.

# Security Policy

## Data Handling and Participant Privacy

Quorum records and transcribes meetings. What data it touches, how long each hop
keeps it, what `meeting.delete` cannot erase, and the join notice every consumer
inherits are documented in [docs/data-handling.md](docs/data-handling.md) —
read that before deploying against a consent regime. This page covers
vulnerability reporting only.

## Reporting a Vulnerability

Please do not report security vulnerabilities through public GitHub issues,
pull requests, or discussions.

Report it privately by email to **security@hivecommons.dev**, the contact
published in the organization's
[security.txt](https://hivecommons.dev/.well-known/security.txt). If that
address is unreachable, contact a repository maintainer directly (see the
maintainers listed on the [hivecommons organization](https://github.com/hivecommons)).

Please include:

- The affected component and the commit or release version.
- A description of the issue and its potential impact.
- Steps to reproduce, with any proof-of-concept or logs.

Do not include live meeting audio, transcripts or tokens; redact them.

## What to Expect

We aim to acknowledge reports within 5 business days, investigate, and
coordinate a fix and disclosure timeline with you. Please allow a reasonable
time to remediate before public disclosure.

## Supported Versions

Only the latest minor release line is supported. Security fixes are published
as a new patch release of that line, not backported to older minors or older
patches; a consumer pinned to an older release takes a fix by upgrading. The
[README](README.md) "Release bundle" section states the full policy.

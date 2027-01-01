# Changelog

All notable changes to `pi-posh-git`. Versions are tag-driven: pushing `vX.Y.Z` triggers CI to publish with OIDC + provenance. Date format: YYYY-MM-DD.

This file ships in the npm tarball on purpose: pi ≥ 1.5.0 reads it after an update and shows entries newer than the last seen version under "Extension Updates" (one line per package when the user turns on `collapseChangelog`).

## [Unreleased]

## [1.5.0] - 2027-01-01

### Added

- `/note chat on|off` and `PI_POSH_GIT_NOTE_CHAT=0` hide the in-chat note bubble. The note is still injected into agent context. `/note chat off` also hides a note that was already queued for the next turn. Wake-on-change injects still show immediately when chat notes are on, without a duplicate bubble on the following turn.

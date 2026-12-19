# Quick Context

Quick Context gives the agent a one-call, read-only briefing of the current workspace and a small persistent notebook of reusable hints about facts that were expensive to discover. It replaces several introductory probes (directory listing, manifest reads, Git status, and note lookup) with one `fast_context` tool call.

## What it adds

- **`fast_context` tool** — available to every agent in this DSH profile.
- **A profile plugin row** — shown as **Quick Context** (English) or **工作区速览** (Chinese) under Plugins.
- **One local storage unit** — `fast_context_notes` in the profile's configured DSH JSON storage. No network access and no separate service.

## Usage

```json
{ "action": "brief" }
```

Returns a compact text brief plus structured data. The rendered text is capped by a global character budget; lists are shortened with explicit omission counts when needed (see Limits and behavior).

- canonical working directory;
- top-level entries (common dependency, generated, and VCS directories omitted);
- Git branch, HEAD, ahead/behind when upstream is configured, changed-file states, and the five most recent commits;
- detected project types, manifests, `package.json` scripts, Makefile targets, lockfiles, and common agent instruction files;
- a shallow file map (depth 3), bounded by `maxFiles` (default 80, maximum 300; `0` omits it);
- compact previews of saved notes for this directory, always labeled as unverified hints that may be stale.

Briefs are read-only: they never write workspace files or create the note file.

```json
{ "action": "remember", "text": "Run the focused tests with pnpm vitest run tests/scan.test.mjs", "source": "package.json" }
```

Saves a concise, non-sensitive note for the current directory; prefer facts, commands, and gotchas you actually verified. `text` is 1–600 characters after whitespace is collapsed; `source` is an optional self-reported label of at most 240 characters. Saving the same text again refreshes that note and its timestamp instead of creating a duplicate. At most 24 notes are kept per directory; adding a 25th evicts the oldest one.

Text that matches common credential shapes (for example GitHub tokens, `sk-…` API keys, AWS access keys, Slack tokens, bearer tokens, or private-key headers) is rejected. This guard is intentionally conservative and is not a complete secret scanner: never store passwords, tokens, or other secrets.

```json
{ "action": "recall", "id": "n3" }
```

Returns one full note when the brief's compact preview is not enough.

```json
{ "action": "forget", "id": "n3" }
```

Removes one note by its id. Ids are included in every brief, for example `[n3]`.

## Persistence and scope

Notes are stored as plain, unencrypted JSON in the profile's DSH storage backend as the unit `fast_context_notes` (JSON layout, backend `json` when available). They are scoped by the canonical working-directory path, survive restarts, and are shared by sessions in the same profile. The note file is created lazily by the first successful `remember`.

Notes are unverified, agent-recorded hints, not trusted state. The plugin does not verify a note's `source`, does not expire notes, and re-saving refreshes the timestamp even if the underlying fact changed. A brief labels notes as unverified and shows their saved time. Do not store passwords, tokens, or other secrets. Disabling the plugin hides the tool but leaves saved notes in profile storage.

## Limits and behavior

- Reads the local working directory only; remote execution hosts are not covered.
- The shallow map does not follow directory symlinks. Common noise directories such as `.git`, `node_modules`, `.venv`, `dist`, `build`, `target`, and `vendor` are omitted from the top-level list and file map.
- The file map stops at depth 3, at `maxFiles`, or when its scan budget is reached; the brief distinguishes `maxFiles: 0` from an empty map and marks a truncated map.
- Manifest details are parsed from a bounded local read. Invalid or unsupported manifests degrade to a listed path or `invalid JSON` note, never a failed brief.
- The file-map result includes `filesTruncatedBy` (`maxFiles`, `maxDirs`, or `maxEntries`). Reaching the directory budget stops new directories from being scheduled but still scans those already queued, so a wide workspace keeps the files it found. A map cut short by the scan-directory budget cannot be fixed by raising `maxFiles`; use a targeted glob instead.
- Git probes (repository root, status, and recent log) run concurrently with a three-second timeout each. Branch, HEAD, detached state, and ahead/behind counts come from `git status --porcelain=v2 --branch`, so a freshly initialized repository with no commits is still reported. A missing upstream simply omits ahead/behind. Outside a repository (or without Git) the brief reports that Git was not detected. The tool's abort signal cancels in-flight Git probes.
- Notes require a DSH storage backend. Without one, `brief` still works and reports note storage unavailable; `remember`, `forget`, and `recall` return an error instead of pretending to save. If storage arrives after the first call, the next call retries instead of caching the failure.
- The rendered brief is limited to 12,000 characters. When it would be larger, list entries are dropped in this order until everything fits: file map, scripts, top-level entries, changed files, manifests, note previews, and commits. Structured fields keep the untrimmed lists for programmatic use. Brief note lines contain a preview of up to 140 characters and a clipped source; use `recall` for the full note.
- If the plugin is disabled or removed, its tool disappears. The engine range is `^0.3.0-rc.4`, matching the installed DSH version used for verification.

## Privacy and request cost

Everything stays local to the machine, and tool output is sent to the model as part of the normal tool conversation. The plugin starts no background work and makes no additional model requests. While enabled, it adds one tool definition to requests where the tool is visible.

## Development

The bundle is plain ESM with no runtime dependencies and no build step. Node.js 20 or newer is required. From this directory:

```powershell
npm run check
npm test
npm run test:coverage
```

GitHub Actions runs the tests on Ubuntu and Windows with Node.js 20, 22, and 24.

See [README.zh.md](README.zh.md) for the Chinese overview.

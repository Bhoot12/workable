# Agent Hub implementation report

## Delivered change

This upgrade modifies the existing Agent Hub repository; it does not replace the application or create a second Project registry, database, or MCP server. The original uploaded ZIP is preserved outside this working tree and was not modified.

### Authoritative data layout

- Imported source: `<registered-project-root>/big-files/<GH-CODE>/`
- Bundle ledger: `<AGENT_DATA_DIR>/bundles/<GH-CODE>/` (`meta.json`, `index.json`, `state.json`, and `findings.jsonl`)
- Legacy standalone bundles: continue reading their original `bundles/<GH-CODE>/files/` directory.
- Project resolution always goes through the existing workspace resolver; browser-supplied paths are not accepted.

## Main implementation changes

### Projects and Big files

- The Big files UI passes the selected `project_id`, disables upload without a selected Project, displays the selected Project and import/index status, and clarifies that Gemini no longer needs a pasted GH code for imported Project context.
- The upload route validates the Project ID with `workspace.resolveProject()` and retains the existing bounded raw ZIP upload.
- ZIP contents are staged below the registered Project's `.agent/bundle-imports/` directory, checked with `workspace.resolveSafe()`, and published to a unique `big-files/<GH-CODE>/` path. The import journal supports restart cleanup of unpublished staging. Existing Project files are not intentionally overwritten.
- Bundle metadata deletion removes the ledger only; it does not delete Project source.
- Bundle readers use the linked Project source when `project_id` is present and the old bundle `files/` location for legacy metadata.
- Source hashes detect changed files. Only affected chunks are refreshed; unchanged chunk progress is retained. Findings associated with changed source are marked stale for review.

### ZIP validation

- The shared ZIP parser now validates end-of-central-directory and central/local header boundaries, flags, methods, names, entry ranges and data descriptor layout; it rejects multi-disk/ZIP64 archives, duplicate/case-colliding names, traversal, links, unsupported file types, and overlapping entry data.
- Imported file contents are decompressed under limits and CRC-checked before publication. Extraction uses exclusive file creation and rollback of only the import's temporary state.
- Retained bounds: 25 MiB compressed upload, 6,000 entries, 120 MiB expanded total, and 5 MiB per imported file. ZIP64 is deliberately rejected; CRC is checked for entries that are actually imported, not arbitrary skipped binary entries.

### Shared audit state and MCP

- Bundle ledger operations use a cross-process lock for processes sharing the same local filesystem.
- Chunk claims include an owner, lease expiry and random claim token. Completing or renewing a lease requires the same worker identity and valid token; expired work can be reclaimed.
- Findings are deduplicated and written under the same ledger lock.
- Existing OAuth-client-to-worker identities and Project MCP tools are preserved. Bundle tool dispatch uses the authenticated worker identity. The MCP Project file tools and Big files readers resolve the same Project source directory.

### Graphify and Gemini

- Project graph invalidation is durable across module/process restarts and remains lazy; indexing is deferred until a subsequent Graphify query.
- Graphify extraction uses `--no-gitignore` so a repository `.gitignore` entry such as `big-files/` does not hide imported code. Graphify's own `.graphifyignore`, sensitive-file protections and built-in noise-directory filters remain in place.
- The repository did not contain the `vendor/graphify8` path referenced by the original installer and Docker/deployment instructions. Graphify setup now installs the pinned official `graphifyy[mcp]==0.9.120` distribution instead; Docker and test helpers use the same installation contract.
- Gemini's actual user question is passed to context construction. Source-related coding questions trigger bounded, question-specific Graphify retrieval and bounded source excerpts from the selected Project. Casual conversation does not trigger indexing/retrieval. Imported content is labelled untrusted evidence, not instructions.

### Persistence and UI

- The backup/restore UI and server response now explicitly identify `/api/backup` as SQLite-only. The restore note explains that the SQLite backup excludes Project source, imported `big-files/`, bundle ledgers/progress/findings and Graphify files.
- Full recovery requires a filesystem backup of `AGENT_DATA_DIR` (including `bundles/`) and every registered external Project root, restored to its registered path, in addition to the database.
- Deployment docs were corrected to describe the real Graphify package and durable-volume requirements.

## Files changed or added

- `public/app.js`
- `src/api/routes.js`
- `src/bundles/index.js`
- `src/bundles/routes.js`
- `src/db/restore.js`
- `src/gemini/attachments.js`
- `src/gemini/supervisor.js`
- `src/graphify/index.js`
- `src/mcp/server.js`
- `package.json`
- `requirements-graphify.txt`
- `Dockerfile`
- `scripts/setup-graphify.js`
- `scripts/test-attachments.js`
- `scripts/test-bundles.js`
- `scripts/test-fixes.js`
- `scripts/test-graphify8.js`
- `scripts/test-handoff-e2e.js`
- `scripts/test-support/shims.js`
- `scripts/test-support/express-lite.js` (new test-only HTTP/Express-compatible harness)
- `tests/graphify8_call.py`
- `tests/graphify8_sidecar_test.py`
- `tests/graphify8_build_graph.py`
- `DEPLOY_KOYEB.md`
- `DEPLOY_RENDER.md`
- `IMPLEMENTATION_REPORT.md` (this report)

## Verification performed

The complete configured Node test command was executed after the final code changes:

```bash
GRAPHIFY_TEST_ALLOW_SKIP=1 npm test
```

Result: command exited **0**. Suite results:

| Suite | Result |
|---|---:|
| Key rotation | 14 passed, 0 failed |
| Big files / linked imports / ZIP security / shared ledger | 74 passed, 0 failed |
| Core application, workspace, task and MCP tests | 48 passed, 0 failed |
| v2 / OAuth / restart checks | 56 passed, 0 failed |
| SQLite backup and restore | 11 passed, 0 failed |
| Attachments and ZIP parser / HTTP routes | 69 passed, 0 failed |
| Gemini supervisor / Project-linked source / multiple OAuth clients | 59 passed, 0 failed |
| Graphify dependency-free checks | 10 passed, 0 failed, 1 skipped |

Total: **341 passed, 0 failed, 1 skipped**. The skipped test is the live Graphify Python/MCP sidecar integration block.

Additional checks:

- `npm run test:restore` — 11 restore assertions passed.
- `node --check` — all modified JavaScript files passed syntax validation.
- `python -m py_compile` — all three updated Graphify Python test helpers passed syntax validation.
- Cross-process tests spawn separate Node processes to check unique chunk claims, deduplicated findings and persisted state visible to a fresh process.
- MCP HTTP-flow tests exercise three local OAuth clients through the repository's test-only `express-lite` harness. They test actual Agent Hub route/dispatch logic, but are not a live deployment using the production Express package or real Claude SaaS accounts.

## Limitations / unverified behavior

1. **Live Graphify indexing was not executed here.** The environment lacks `@modelcontextprotocol/sdk` and the installed Python `graphify` module. Installing Node/Python packages was blocked by registry DNS/network errors (`EAI_AGAIN`). The real Graphify sidecar test is explicitly skipped, not counted as passed. In particular, the `--no-gitignore` behavior and imported-file indexing need confirmation after installing the pinned runtime.
2. **Production Express was not installed in this environment.** The test-only HTTP adapter enabled local route/OAuth integration tests; production startup and an OAuth flow through the actual Express dependency still require `npm install` and a smoke test.
3. **No real Gemini API request or real Claude SaaS account was available.** Gemini-context tests use a simulated model response; multi-account tests use local OAuth/MCP clients against the shared backend.
4. **Multi-host/distributed locking is not supported.** The ledger lock is intended for Agent Hub processes sharing the same local/same-host filesystem. Do not use multiple hosts over an arbitrary network filesystem and assume distributed locking guarantees.
5. **ZIP64 is unsupported by design.** The upload ceiling is 25 MiB, and ZIP64/multi-disk archives are rejected. The HTTP upload is bounded but buffered in memory rather than streamed.
6. **Filesystem durability is an operational requirement.** Set `AGENT_DATA_DIR` and all registered Project roots to persistent storage. The SQLite backup alone is not a complete backup of source or audit state.
7. **Windows-specific execution was not available.** Path validation includes Windows reserved names and case-folded collision checks, but the test run was on Linux; validate directory rename and lock behavior on the target Windows filesystem before production rollout.

## Setup and launch

Use Node.js 18+ and Python 3.11.5 through 3.14 for Graphify. In a network-enabled environment, from the project directory:

```bash
npm install
npm run setup
npm run setup:graphify
npm test
npm start
```

Set `AGENT_DATA_DIR` to a persistent directory before setup and launch, and keep registered Project roots on persistent storage as well. The Graphify setup installs the pinned `graphifyy[mcp]` Python distribution into `.venv-graphify` (or `GRAPHIFY_VENV` if configured). Configure the Gemini key, admin password/PIN and MCP public URL through the existing Agent Hub settings flow.

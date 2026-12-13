# Project ZIP Import and Graphify Diagnostics

## Import a partially completed local project

Open **Projects**, select the destination Project, then choose **Import project ZIP**. Create a ZIP from the folder that contains the project files (the folder itself may be the ZIP's top-level directory). The import writes files into the selected Project root, preserving relative paths. Claude accounts connected to this Agent Hub read the same Project files through MCP; Gemini can use the same Project context.

Limits and safeguards:

- ZIP upload limit: 25 MB compressed.
- Maximum scanned ZIP entries: 2,000; maximum imported files: 1,000.
- Maximum expanded data: 150 MB; maximum individual file: 25 MB.
- Existing files are not replaced unless **replace existing files on upload** is checked.
- `.git`, `node_modules`, `.agent`, virtual environments, common build/cache folders, `.env` secret files, and private-key files are excluded.
- ZIP paths are validated, symbolic links are skipped, and extracted bytes are checked against the ZIP CRC and declared size.
- After a successful import, the Project's Graphify index is marked stale and will refresh on the next Graphify query. The import itself does not start a potentially long indexing job.

The existing **Upload folder** action remains available for browsers that support selecting directories. The ZIP action is an alternative for whole project folders.

## Graphify diagnostic findings

Confirmed from the uploaded source and prior Render error context:

1. Graphify requires Python `>=3.11.5,<3.15`. A Python `3.11.2` interpreter is rejected by `src/graphify/index.js` and `scripts/setup-graphify.js`.
2. The uploaded `Dockerfile` uses `python:3.12-slim-bookworm`, builds `/opt/venv-graphify`, installs `requirements-graphify.txt`, and sets `GRAPHIFY_VENV=/opt/venv-graphify`. This satisfies the Python minor-version requirement when Render actually deploys this Dockerfile.
3. If Render is still using its native Node runtime rather than the repository Dockerfile, the container may expose the older system Python (the previously observed `3.11.2`) and Graphify will not start. This is a conditional diagnosis; the current Render runtime configuration was not accessible through the Workable connector during this check.
4. The current Workable connector successfully returned project metadata, tasks, workers, Git status, and Graphify memory status earlier in the session. Graphify memory reported `graph_state: none`, no graph version, and zero implementation summaries.
5. A fresh `graphify_index` invocation did not return a Graphify exception: the Workable tool was unavailable in the latest retry (`tools.mcp__workable__graphify_index is not a function`). Earlier indexing and code-search calls timed out at the tool orchestration layer. Therefore, the present index failure's exact runtime stderr has not been captured and must not be guessed.
6. The current local sandbox has Python `3.13.5` but does not have `graphify`, `mcp`, or `tree_sitter` installed; `node_modules` is also absent. This confirms that a full local application/Graphify integration test could not be run here. It does not describe the live Render container.

## Validation run

- `node --check src/project/transfer.js`
- `node --check src/api/routes.js`
- `node --check app.js`
- `node --check public/app.js`
- `node scripts/test-project-zip-import.js`

The focused ZIP-import test passed, covering nested paths, no-overwrite by default, explicit overwrite, secret/dependency exclusions, traversal rejection, and Graphify invalidation.

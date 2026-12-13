# Agent Hub Auto-Handoff (Chrome Extension)

Manifest V3 extension that keeps active Claude workers alive during long commands, confirms real usage-limit banners on `claude.ai`, and automatically hands off tasks to the next open Claude Chrome Profile.

## How it works

1. **No false "not responding" timeouts:** While `claude.ai` is actively streaming/generating, the extension sends `POST /api/workers/:id/heartbeat` (`state: "generating"`) every ~30s so Agent Hub keeps `last_seen` fresh.
2. **Confirmed exhaustion detection:** Only when a usage-limit banner/alert appears outside the chat message history (confirmed twice in a row), the extension calls `POST /api/workers/:id/handoff` to put that worker on cooldown and release its task to `waiting_resume`.
3. **Automatic cross-profile resume:** Another open Chrome Profile's extension claims the stranded task atomically via `POST /api/workers/:id/claim-handoff`, opens `https://claude.ai/new`, pastes the continuation prompt, and submits it. Claude then uses your connected Agent Hub MCP server (`/mcp`) to call `resume_task`.

## Setup (once per Chrome Profile)

1. Open `chrome://extensions` in that Chrome Profile.
2. Enable **Developer mode** (top right) -> click **Load unpacked** -> select this `extension/` folder.
3. Click the **Agent Hub Auto-Handoff** icon:
   - **Agent Hub URL:** `https://workable-hub.onrender.com` (pre-filled)
   - **Admin Password:** your Agent Hub `ADMIN_PASSWORD`
   - Click **Connect & Load Workers** and choose the Worker assigned to that Chrome Profile (e.g. `Claude-1` in Profile 1, `Claude-2` in Profile 2).
   - Click **Save**.
4. Make sure each Claude account has your Agent Hub MCP connector (`https://workable-hub.onrender.com/mcp`) enabled in Claude.ai **Settings → Integrations**.

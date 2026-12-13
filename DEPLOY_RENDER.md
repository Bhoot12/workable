# Deploying Agent Hub to Render (Free, No Credit Card)

## What changed from the Koyeb version

On Koyeb the MCP server ran on a separate port (3002). Render's free tier only
exposes **one port per service**, so the MCP handler is now mounted directly on
the same Express app when `NODE_ENV=production`. Everything else is identical.

---

## Step 1: Push to GitHub

```bash
git init
git add .
git commit -m "initial commit"
# Create a NEW repo on github.com, then:
git remote add origin https://github.com/YOUR_USERNAME/agent-hub.git
git push -u origin main
```

---

## Step 2: Sign up at Render

- Go to https://render.com
- Click **Get Started for Free**
- Sign up with GitHub — **no credit card required**

---

## Step 3: Create a Web Service

1. From the Render dashboard click **New → Web Service**
2. Connect your GitHub account if prompted
3. Select your `agent-hub` repo → click **Connect**

---

## Step 4: Configure the service

| Setting | Value |
|---------|-------|
| **Name** | `agent-hub` (or anything you like) |
| **Region** | Closest to you |
| **Branch** | `main` |
| **Runtime** | `Docker` (uses the `Dockerfile` in the repo: Node 22 + Python 3.12 + pinned Graphify-8 (`graphifyy[mcp]`)) |
| **Build / Start Command** | leave empty - the Dockerfile builds the image and starts `node src/index.js` |
| **Instance Type** | **Free** |

---

## Step 5: Add Environment Variables

In the **Environment** tab, add these:

| Key | Value |
|-----|-------|
| `NODE_ENV` | `production` |
| `GEMINI_API_KEYS` | `your_gemini_key_here` |
| `AGENT_DATA_DIR` | `/data/agent-hub-data` (requires a persistent disk - see below; `/tmp` is wiped on every restart) |

Leave `MCP_TOKEN` blank — it will be auto-generated on first run and printed
in the logs. Copy it from there.

---

## Step 6: Deploy

Click **Create Web Service**. Render will:
1. Pull your code from GitHub
2. Run `npm install`
3. Start your app
4. Give you a free HTTPS URL like: `https://agent-hub-xxxx.onrender.com`

Deploys happen automatically on every `git push` to `main`.

---

## Step 7: Get your MCP token

After the first deploy, open **Logs** in the Render dashboard. Look for:

```
[MCP] Generated token: abc123...
[MCP] Add this to Claude: Authorization: Bearer abc123...
```

Copy that token. You'll use it as the PIN when connecting Claude.

---

## Step 8: Connect Claude to your MCP

Your MCP endpoint is:
```
https://agent-hub-xxxx.onrender.com/mcp
```

1. Visit `https://agent-hub-xxxx.onrender.com` to open the Agent Hub UI
2. In **Claude.ai → Settings → Integrations → Add MCP Server**:
   - URL: `https://agent-hub-xxxx.onrender.com/mcp`
   - Claude will walk you through OAuth — enter the token from Step 7 as the PIN

---

## ⚠️ Important Notes

### Free tier spin-down
Render's free web services **spin down after 15 minutes of inactivity** and
take ~1 minute to wake up on the next request. This is fine for MCP use —
Claude will simply retry. If you want always-on, upgrade to the $7/mo Starter.

### SQLite persistence (important - this is what caused "all my data disappeared")
Anything under `/tmp` is **erased whenever the service spins down, restarts or redeploys**: tasks, checkpoints, handoffs, worker
accounts, OAuth logins, graph memory and the project files workers wrote. On Render a persistent **Disk** is attached to a paid
instance type (the free web service cannot mount one - verify current pricing in the Render dashboard). Options:

1. Paid instance + Disk (mount `/data`) and set `AGENT_DATA_DIR=/data/agent-hub-data`; keep project folders under `/data` too.
2. Run Agent Hub on your own always-on machine (or any host with a real volume).
3. On a free/ephemeral host, treat it as disposable: `GET /api/backup` downloads **SQLite only** (not Project source, Big files imports, bundle metadata/audit progress/findings, or Graphify files). A full recovery requires a filesystem backup of the entire `AGENT_DATA_DIR` and every registered external Project root, plus the SQLite `.db`; keep the real project code in Git as an additional safeguard. Agent Hub prints a `[DATA LOSS RISK]` warning at startup and `GET /api/system` reports
   `persistence.ephemeral` whenever the data directory is on temporary storage.

### Keeping it awake (optional)
If spin-down is annoying, use a free uptime monitor to ping your service every
10 minutes:
- https://uptimerobot.com (free, no card)
- Monitor URL: `https://agent-hub-xxxx.onrender.com/health` (HTTP keyword: `ok`)


---

## Graphify-8 (Python sidecar)

Agent Hub's code graph is the official **Graphify-8** Python distribution (`graphifyy[mcp]`), which needs Python 3.11.5-3.14. Render's native *Node*
runtime does not guarantee Python, so use the **Docker** runtime (the repo `Dockerfile` installs Node 22, Python 3.12
and the pinned `requirements-graphify.txt`). Python runs as a local sidecar inside the same container; no extra service
and no paid API is needed (indexing uses `graphify extract . --code-only`).

- Graph data is written to `<project>/.agent/graphify8/`. The free tier has no persistent disk, so graphs are rebuilt
  lazily after a redeploy; attach a Render Disk and keep projects (and `AGENT_DATA_DIR`) on it to persist them.
- If you prefer the native Node runtime, use Build Command
  `npm install && python3 -m venv .venv-graphify && .venv-graphify/bin/pip install -r requirements-graphify.txt`
  **only if** the service image provides Python 3.11.5-3.14 - verify with the Render shell. If Python is missing,
  Agent Hub still runs and Graphify tools return a clear "Graphify-8 runtime unavailable" error.
- Status: this deployment path has NOT been executed on Render by the author of this change.

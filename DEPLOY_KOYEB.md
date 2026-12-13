# Deploying Agent Hub to Koyeb (Free, No Credit Card)

## Steps

### 1. Push to GitHub
```bash
git init
git add .
git commit -m "initial commit"
# Create a repo on github.com, then:
git remote add origin https://github.com/YOUR_USERNAME/agent-hub.git
git push -u origin main
```

### 2. Sign up at koyeb.com
- Go to https://app.koyeb.com/signup
- Sign up with GitHub (no credit card needed)

### 3. Create a new App on Koyeb
- Click **"Create App"**
- Choose **GitHub** as source
- Select your `agent-hub` repo
- Branch: `main`

### 4. Configure the service
- **Builder:** Dockerfile (the repo `Dockerfile` provides Node 22 + Python 3.12 + pinned Graphify-8 Python package (`graphifyy[mcp]`)). A pure Node buildpack has no guaranteed Python, so Graphify-8 would be unavailable.
- **Run command:** leave default (Dockerfile `CMD node src/index.js`)
- **Port:** `8000` (Koyeb default) — it sets PORT automatically

### 5. Add Environment Variables
In the Koyeb dashboard under "Environment variables", add:

| Key | Value |
|-----|-------|
| `NODE_ENV` | `production` |
| `KOYEB` | `true` |
| `AGENT_DATA_DIR` | a path on a Koyeb Volume (e.g. `/data/agent-hub-data`). `/tmp` is wiped on every restart/redeploy. |

### 6. Deploy!
- Click **Deploy**
- Koyeb gives you a free HTTPS URL like: `https://your-app-xxx.koyeb.app`

---

## Connecting Claude to your MCP

After deploy, your MCP endpoint is:
```
https://your-app-xxx.koyeb.app/mcp
```

1. First visit `https://your-app-xxx.koyeb.app` to set up the app
2. Get your MCP token from the UI or from the deploy logs
3. In Claude.ai → Settings → Integrations → Add MCP Server:
   - URL: `https://your-app-xxx.koyeb.app/mcp`
   - It will walk you through OAuth

---

## ⚠️ Important Notes

- **`/tmp` is ephemeral**: with `AGENT_DATA_DIR` under `/tmp` all data (tasks, handoffs, accounts, memory, project files) is lost on restart/redeploy.
- Mount a Koyeb Volume and point `AGENT_DATA_DIR` (and your project folders) at it - check Koyeb's current plan limits, I have not verified volume availability on the free tier.
- `GET /api/backup` downloads **SQLite only**; it does not contain Project source, imported `big-files/<GH>` trees, `bundles/<GH>` ledgers/progress/findings, or Graphify files. For full recovery, back up the entire `AGENT_DATA_DIR` volume (including `bundles/` and managed `projects/`) and every registered Project folder stored outside it. Restore those filesystem paths before restoring the `.db` file. Agent Hub warns at startup (`[DATA LOSS RISK]`) when the data dir is temporary.
- The app runs 24/7 even when your laptop is off ✅
- HTTPS is automatic ✅


---

## Graphify-8 (Python sidecar)

The code graph engine is the pinned Graphify-8 Python package (`graphifyy[mcp]`) (Python 3.11.5-3.14), run as a local stdio MCP sidecar inside the
container. Indexing is local (`graphify extract . --code-only`): no Gemini/Claude key, no Graphify Cloud. Graph data lives
in `<project>/.agent/graphify8/`; `/tmp` (as in `AGENT_DATA_DIR=/tmp/...`) is ephemeral on Koyeb, so graphs are re-indexed
lazily after redeploys unless projects live on a volume. Status: not executed on Koyeb by the author of this change.

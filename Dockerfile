# Node.js (Agent Hub) + Python 3.12 (Graphify-8 sidecar) in one image.
# Debian bookworm's own python3 is 3.11.2 (< 3.11.5), so we start from the official Python image and add Node.
FROM node:22-bookworm-slim AS node
FROM python:3.12-slim-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && apt-get update && apt-get install -y --no-install-recommends git build-essential \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV GRAPHIFY_VENV=/opt/venv-graphify
COPY requirements-graphify.txt ./
RUN python -m venv $GRAPHIFY_VENV \
 && $GRAPHIFY_VENV/bin/pip install --no-cache-dir -r requirements-graphify.txt \
 && $GRAPHIFY_VENV/bin/python -c "import graphify.serve, mcp, tree_sitter"
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
ENV NODE_ENV=production
# Persistent disk/volume: mount it and point AGENT_DATA_DIR (database) at it; project graphs live in <project>/.agent/graphify8.
CMD ["node", "src/index.js"]

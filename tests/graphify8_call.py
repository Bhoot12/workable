"""TEST HELPER: one real Graphify-8 MCP tool call against a project, via the installed `graphifyy` package over stdio
(a fresh sidecar process per call). Usage: python tests/graphify8_call.py <project_path> <tool> '<json args>'"""
import asyncio, json, os, sys, tempfile

async def main(project, tool, args):
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE") if k in os.environ}
    env.update({"GRAPHIFY_OUT": ".agent/graphify8", "PYTHONUNBUFFERED": "1"})
    params = StdioServerParameters(command=sys.executable, args=["-m", "graphify.serve"], env=env, cwd=tempfile.gettempdir())
    async with stdio_client(params) as (r, w):
        async with ClientSession(r, w) as s:
            await s.initialize()
            res = await s.call_tool(tool, {**args, "project_path": project})
            print("\n".join(c.text for c in res.content if c.type == "text"))

asyncio.run(main(sys.argv[1], sys.argv[2], json.loads(sys.argv[3] if len(sys.argv) > 3 else "{}")))

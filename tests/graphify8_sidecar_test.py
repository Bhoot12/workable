"""Real Graphify-8 sidecar test (no tree-sitter needed): starts the installed `graphifyy` `graphify.serve` over stdio exactly as Agent Hub does
(GRAPHIFY_OUT=.agent/graphify8, no default graph), then queries two hand-built project graphs through project_path.
Run: python tests/graphify8_sidecar_test.py"""
import asyncio, json, os, sys, tempfile, pathlib
os.environ["GRAPHIFY_OUT"] = ".agent/graphify8"
import networkx as nx
from graphify.export import to_json
from graphify.cluster import cluster

def make_project(base, name, files):
    root = pathlib.Path(base) / name; (root / ".agent" / "graphify8").mkdir(parents=True)
    G = nx.Graph()
    for f in files:
        G.add_node(f, label=f, source_file=f, source_location="L1", file_type="code")
    for a, b in zip(files, files[1:]):
        G.add_edge(a, b, relation="imports", confidence="EXTRACTED", source=a, target=b)
    comms = cluster(G)
    to_json(G, comms, str(root / ".agent" / "graphify8" / "graph.json"))
    return root

async def main():
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    with tempfile.TemporaryDirectory() as tmp:
        a = make_project(tmp, "projA", ["alpha.py", "shared.py"])
        b = make_project(tmp, "projB", ["beta.py", "other.py", "more.py"])
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE") if k in os.environ}
        env.update({"GRAPHIFY_OUT": ".agent/graphify8", "PYTHONUNBUFFERED": "1"})
        params = StdioServerParameters(command=sys.executable, args=["-m", "graphify.serve"], env=env, cwd=tmp)
        results = []
        def check(label, cond): results.append((label, bool(cond))); print(("  ok  " if cond else "  FAIL"), label)
        async with stdio_client(params) as (r, w):
            async with ClientSession(r, w) as s:
                await s.initialize()
                tools = {t.name for t in (await s.list_tools()).tools}
                check("sidecar exposes query_graph/get_neighbors/affected/get_node/get_section/get_community/god_nodes/graph_stats/shortest_path",
                      {"query_graph","get_neighbors","affected","get_node","get_section","get_community","god_nodes","graph_stats","shortest_path"} <= tools)
                async def call(tool, **kw):
                    res = await s.call_tool(tool, kw); return getattr(res, "is_error", getattr(res, "isError", False)), "\n".join(c.text for c in res.content if c.type == "text")
                _, sa = await call("graph_stats", project_path=str(a)); _, sb = await call("graph_stats", project_path=str(b))
                check("project A graph has 2 nodes", "Nodes: 2" in sa)
                check("project B graph has 3 nodes (isolated from A)", "Nodes: 3" in sb)
                _, q = await call("query_graph", question="alpha", project_path=str(a))
                check("query_graph finds alpha.py in A", "alpha.py" in q)
                _, q2 = await call("query_graph", question="alpha", project_path=str(b))
                check("query_graph in B does not leak A's alpha.py", "alpha.py" not in q2)
                _, n = await call("get_neighbors", label="alpha.py", project_path=str(a))
                check("get_neighbors returns shared.py", "shared.py" in n)
                _, af = await call("affected", target="shared.py", project_path=str(a))
                check("affected(shared.py) lists alpha.py", "alpha.py" in af)
                _, sp = await call("shortest_path", source="beta.py", target="more.py", project_path=str(b))
                check("shortest_path in B", "beta.py" in sp and "more.py" in sp)
                _, missing = await call("graph_stats", project_path=str(pathlib.Path(tmp) / "nope"))
                check("unindexed project -> error text, sidecar survives", "not found" in missing.lower() or "error" in missing.lower() or "could not" in missing.lower())
                _, again = await call("graph_stats", project_path=str(a))
                check("sidecar still serves after an error", "Nodes: 2" in again)
        bad = [l for l, ok in results if not ok]
        print(f"\n{len(results)-len(bad)}/{len(results)} passed"); sys.exit(1 if bad else 0)
asyncio.run(main())

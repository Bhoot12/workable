"""TEST HELPER: write <project>/.agent/graphify8/graph.json with Graphify-8's own to_json()/cluster() from a node/edge spec.
Stands in for `graphify extract` ONLY in environments without the tree-sitter grammars. Usage: python build_graph.py <project> <spec.json>"""
import json, os, sys, pathlib
os.environ["GRAPHIFY_OUT"] = ".agent/graphify8"
import networkx as nx
from graphify.export import to_json
from graphify.cluster import cluster
project, spec = sys.argv[1], json.load(open(sys.argv[2]))
G = nx.Graph()
for n in spec["nodes"]: G.add_node(n["id"], label=n["label"], source_file=n["source_file"], source_location=n.get("loc", "L1"), file_type="code")
for e in spec["edges"]: G.add_edge(e["s"], e["t"], relation=e["relation"], confidence="EXTRACTED", source=e["s"], target=e["t"])
out = pathlib.Path(project) / ".agent" / "graphify8"; out.mkdir(parents=True, exist_ok=True)
(out / "graph.json").unlink(missing_ok=True)  # fresh write: the merge-with-existing path needs the tree-sitter extractors
to_json(G, cluster(G), str(out / "graph.json"))

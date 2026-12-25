# python summary.py <folder of a run>. Ends with 1 if a check failed, a case broke off, or a case is missing.
import json, os, sys
E = [json.loads(l) for l in open(os.path.join(sys.argv[1], "events.jsonl"), encoding="utf8") if l.endswith("}\n")]
C = [e for e in E if e["kind"] == "check"]; bad = [e for e in C if not e["ok"]]; broke = [e for e in E if e["kind"] == "driver-error"]
S = [e["old"] - e["says"] for e in E if e["kind"] == "sent" and e["says"] is not None]
print("cases:", ", ".join(e["k"] for e in E if e["kind"] == "disturb"), "- to the end:", any(e["kind"] == "done" for e in E))
print("checks: %d, failed: %d" % (len(C), len(bad)))
for e in bad + broke: print("  FAILED" if e in bad else "  BROKE OFF", json.dumps(e)[:600])
print("readings sent: %d, of unknown age: %d, at most %.1f s older than said" % (sum(e["kind"] == "sent" for e in E), sum(e["kind"] == "sent" and e["says"] is None for e in E), max(S, default=0)))
sys.exit(bool(bad or broke or not C or not any(e["kind"] == "done" for e in E)))

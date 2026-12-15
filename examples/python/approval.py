"""Asks for an approval and exits 0 only when approved."""
import sys

from herald import SyncHerald

with SyncHerald() as herald:
    answer = herald.ask("Deploy to production?", body="The checks passed.", actions=["Approve", "Reject"], timeout=600)
print(answer["action"])
sys.exit(0 if answer["action"] == "Approve" else 1)

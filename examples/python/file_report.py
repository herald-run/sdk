"""Sends a file as a report: upload it, then attach it to a message card."""
import sys
from pathlib import Path

from herald import SyncHerald

if len(sys.argv) != 2:
    sys.exit("Usage: python file_report.py <file>")
path = Path(sys.argv[1])
with SyncHerald() as herald:
    file = herald.upload(path.name, path.read_bytes(), "application/pdf")
    card = herald.send(title="Nightly report", body="The report is attached.", files=[file.wire()])
print(card.id)

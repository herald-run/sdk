# Examples

Each example reads the token from `HERALD_API_KEY` (or `HERALD_TOKEN`); `HERALD_URL` picks another server.

- JSON inputs: `approval.json` and `questions.json` are `ask` input; `launcher.json` and `custom.json` are panels for `createPanel` (`type` plus state). `runner.json` configures `herald listen`.
- TypeScript (`ts/`, Node.js 22.18+ runs `.ts` directly): `npm install`, then `node approval.ts`, `node file-report.ts report.pdf`, `node pull-runner.ts`, `WEBHOOK_SECRET=… node webhook-receiver.ts`.
- Python (`python/`): `pip install --pre herald-run`, then `python approval.py`, `python file_report.py report.pdf`, `python pull_runner.py`.

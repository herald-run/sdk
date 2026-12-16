# @herald-run/mcp

[MCP](https://modelcontextprotocol.io) server for [Herald](https://herald.run), the human-in-the-loop inbox for agents. It lets Claude Code, Codex and other MCP clients message you, ask for approvals and input, move files and exchange secrets. Node.js 20 or later; stdio transport.

```sh
npx @herald-run/cli login                      # stores a token this server reuses
claude mcp add herald -- npx -y @herald-run/mcp
```

For Codex, add it to `~/.codex/config.toml`:

```toml
[mcp_servers.herald]
command = "npx"
args = ["-y", "@herald-run/mcp"]
```

Agent skills that use these tools are at [herald.run/skills](https://herald.run/skills).

## Authentication

`HERALD_API_KEY` (or `HERALD_TOKEN`) wins; otherwise the server reads the CLI's stored login for `HERALD_PROFILE` (default profile if unset). `HERALD_URL` selects another server. Content is always end-to-end encrypted; tokens without a key are refused. Items the connection cannot decrypt are reported as unreadable.

## Tools

| Tool                                                  | Does                                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `send`                                                | Markdown message card, optional file paths to attach.                                                 |
| `ask`                                                 | Approval, choices, `questions`, form (`fields` or JSON `schema`), buttons or free text; waits.        |
| `wait`                                                | Keep waiting on a pending request.                                                                    |
| `card_set`, `card_update`, `card_append`              | A keyed list, stat or custom card on the board: replace, patch (or `live`), append a log line or row. |
| `card_events`, `card_close`, `card_get`, `cards_list` | Wait for the person's events, close or delete a card, read one card (with items), list cards.         |
| `chat_send`, `chat_read`, `chat_wait`                 | Chat cards: send (a title creates the chat), read with edits applied, wait for the next message.      |
| `chat_react`, `chat_edit`, `chat_pin`                 | React to, edit or pin a message.                                                                      |
| `agent_register`, `presence_set`                      | An agent card people can chat with, and its status.                                                   |
| `download_file`                                       | Saves an attachment of a card to a new file.                                                          |
| `request_secret`, `send_secret`, `request_file`       | Encrypted secret or file exchange through a new 0600 file; only the status is returned.               |

`ask` and `wait` block for `wait` (default 10m), then return `status: "pending"` with the card ID; the request stays open until its `deadline` (default 1h). Secret values and requested files never appear in tool results. Docs: https://herald.run/docs/agents/. MIT licensed.

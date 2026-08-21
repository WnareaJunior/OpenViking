---
description: Show which OpenViking memory namespace this project uses
allowed-tools: Bash(node:*)
---

Run:

```
node ${CLAUDE_PLUGIN_ROOT}/scripts/project-status.mjs --path "$(pwd)"
```

Relay the output to the user as-is. Then, depending on what it says:

- **Shared namespace** — mention that `/ov-init` gives this project private
  memories, and that it writes one small file: nothing is deleted, re-indexed,
  or re-embedded.
- **Private namespace** — nothing more to do; do not suggest re-running
  `/ov-init`.
- **Server unreachable** — say that recall and capture are silently inactive
  until the OpenViking server is running, and suggest `openviking-server` /
  `openviking-server doctor`.

Do not modify any files in this command.

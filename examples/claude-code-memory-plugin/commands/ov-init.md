---
description: Register the current project for isolated OpenViking memory (per-project namespace)
---

Register this directory as an isolated OpenViking memory project.

Follow these steps exactly:

1. Determine the current working directory (the directory Claude Code was
   started in). State it back to the user clearly, e.g.:
   "This will register `<cwd>` as the project root for OpenViking memory."

2. Ask the user to confirm that this is the directory they want as the
   memory boundary. In the same message, mention: **monorepo users should
   run `/ov-init` inside the specific package folder they want isolated**,
   not the monorepo root — nested `.ovproject` markers are supported, and
   the nearest one (walking up from wherever Claude is invoked) wins.

   Wait for the user's confirmation before doing anything else. If they name
   a different directory, use that directory instead of the original cwd.

3. Ask the user for an optional display name for this project. If they
   don't provide one, default to the directory's basename.

4. Run:
   ```
   node ${CLAUDE_PLUGIN_ROOT}/scripts/project-init.mjs --path "<confirmed root>" --name "<name>"
   ```
   (Add `--force` only if the user explicitly asks to re-register / regenerate
   an existing project's namespace — warn them first that this starts a new,
   empty namespace for the project and is not reversible.)

5. Relay the script's stdout to the user verbatim — do not summarize away
   the explanatory note at the end of its output (the one starting
   "Nothing was re-embedded, re-indexed, or scanned…"). That note is there
   specifically so this doesn't read as data loss: previously captured
   project memories under the old shared namespace simply won't show up
   under the new one; user-scope memories (preferences) still follow the
   user everywhere; nothing was deleted or recomputed.

6. If the script exits non-zero or prints an error, show the error to the
   user as-is and stop — do not retry automatically or fall back to writing
   the marker yourself.

Do not read, index, embed, or scan any project files as part of this
command. This command's only job is to write a small marker file and one
registry entry; it must stay effectively instant.

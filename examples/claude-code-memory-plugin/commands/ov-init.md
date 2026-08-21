---
description: Give this project its own private OpenViking memory namespace
argument-hint: "[display name]"
allowed-tools: Bash(node:*)
---

Register the current project with OpenViking so its memories are kept separate
from every other project on this machine.

Follow these steps exactly. Do not skip the confirmation.

1. Report the current working directory to the user and ask them to confirm it
   is the project root they want as the memory boundary. Include this note:

   > If this is a monorepo and you want per-package memory, cancel and run
   > `/ov-init` from inside the package folder instead. The nearest marker
   > wins, so a package can carve out its own namespace inside a marked repo.

2. Ask for an optional display name. It only labels the namespace, so anything
   readable is fine. If the user passed `$ARGUMENTS`, offer that as the name;
   otherwise the default is the directory's basename. Do not ask twice — if the
   user gives a name in their confirmation, use it.

3. Once they confirm, run:

   ```
   node ${CLAUDE_PLUGIN_ROOT}/scripts/project-init.mjs --path "<confirmed root>" --name "<name>"
   ```

   Pass `--name` only if the user chose one.

4. Relay the script's output to the user verbatim, or close to it. It is
   written for them. In particular, keep these points intact — the second one
   matters, because an empty namespace can otherwise read as data loss:

   - memories captured here from now on stay in this project's namespace, and
     user-scope memories (their preferences) still follow them everywhere;
   - **nothing was deleted, re-indexed, or re-embedded.** `/ov-init` writes one
     small file. The new namespace starts empty; anything captured in this
     directory before now still exists under the previous shared namespace, it
     just won't surface here any more.

5. If the script reports that the project is already registered, say so plainly
   and stop. Do not pass `--force` unless the user explicitly asks for a fresh
   namespace — `--force` abandons the current one (nothing is deleted, but the
   memories under it stop being reachable from this project).

If the script fails, show the error and stop. Do not try to create
`.ovproject` by hand — the id must come from the script.

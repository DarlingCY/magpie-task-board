---
name: taskboard
description: Read and update a project's TaskBoard.md task board (To Do / In Progress / Done with comments) through the taskboard MCP tools. Use when the user asks what is planned or in progress, wants a task added, moved, or completed, or wants a comment recorded on a task.
---

# Task board

Each project keeps its tasks in `TaskBoard.md` at the project root. The
`taskboard` MCP server reads and writes that file; the web board shows the same
file.

## Find the board

- `list_projects` lists boards under the server's workspace root, which is the
  directory the agent starts in by default.
- Pass `project` only when the target is not the current project root: a project
  id from `list_projects`, a directory, or a path to a `TaskBoard.md`.

## Work with tasks

- Read: `get_board` returns the three columns with ids, priority, tags,
  descriptions, and comments.
- Add: `create_task` (title required; `status` defaults to `todo`).
- Edit: `update_task` changes title, description, priority, tags, or status;
  `move_task` changes column and position.
- Comments: `add_comment`, `delete_comment`.
- Remove: `delete_task` deletes the task and its comments. Confirm with the user
  before calling it.

## Conventions

- Keep ids as written; never invent or rewrite `id`, `created`, or `updated`.
- Columns are `todo`, `in-progress`, and `done`; the headings `## To Do`,
  `## In Progress`, and `## Done` are authoritative.
- Do not hand-edit `#### Comments`; use the tools so ids and timestamps stay
  consistent.
- Move finished work to `done` and add a short comment recording the outcome.
- `TaskBoard.md` belongs to the project; keep edits scoped to the requested task
  and leave unrelated lines alone.

---
name: taskboard
description: Read and update a project's TaskBoard.md task board (Awaiting Confirmation / To Do / In Progress with comments) through the taskboard MCP tools. Use when the user asks what is planned or in progress, wants a task added, moved, or removed, or wants a comment recorded on a task.
---

# Task board

Each project keeps its tasks in `TaskBoard.md` at the project root. The
`taskboard` MCP server reads and writes that file; the web board shows the same
file.

## Find the board

- `list_projects` returns the registered project folders and their task
  counts (`confirm`, `todo`, `in-progress`, `total`).
- Pass `project` to address a board other than the default: a project id from
  `list_projects`, an exact project name, a registered folder, or a path to a
  `TaskBoard.md`.
- Without `project`, the tools use the server's default project, or the only
  registered project. When several projects are registered, name the one you
  mean.
- Register a folder that is missing from the list with `create_project`
  (`directory` required, an absolute folder path; `name` optional); it creates
  the folder and an empty `TaskBoard.md` if needed.

## Work with tasks

- Read: `get_board` returns the three columns (`confirm`, `todo`,
  `in-progress`) with ids, priority, descriptions, and comments.
- Add: `create_task` (title required; `status` defaults to `todo`).
- Edit: `update_task` changes title, description, priority, or status;
  `move_task` changes column and position.
- Comments: `add_comment`, `delete_comment`.
- Remove: `delete_task` deletes the task and its comments. Confirm with the user
  before calling it.

## Conventions

- Keep ids as written; never invent or rewrite `id`, `created`, or `updated`.
- Columns are `confirm`, `todo`, and `in-progress`, in that order; the headings
  `## Awaiting Confirmation`, `## To Do`, and `## In Progress` are
  authoritative. New tasks default to `todo`; `confirm` holds work waiting for
  the user's sign-off.
- Do not hand-edit `#### Comments`; use the tools so ids and timestamps stay
  consistent.
- Move work along the columns with `move_task` (`confirm` -> `todo` ->
  `in-progress`) and add a short comment when the state changes.
- `TaskBoard.md` belongs to the project; keep edits scoped to the requested task
  and leave unrelated lines alone.
- There is no Done column: a legacy `## Done` / `## Completed` section is
  deleted by the one-time board migration, so never write one.

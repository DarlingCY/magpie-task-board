---
name: taskboard
description: Read and update a project's TaskBoard.md task board (Awaiting Confirmation / To Do / In Progress with comments) through the taskboard MCP tools. Use when the user asks what is planned or in progress, wants a task added, moved, or removed, or wants a comment recorded on a task.
---

# Task board

Each project keeps its tasks in `TaskBoard.md` at the project root. The
`taskboard` MCP server reads and writes that file; the web board shows the same
file.

## The one rule to get right

- Finished work is NEVER `confirm` (待确认). There is no Done column: when a
  task is delivered, add a completion comment and delete it with `delete_task`.
- `confirm` is only for a task that is **blocked on a human decision** before it
  can continue. The tools require `question` for that move (the concrete
  question the human must answer) and reject the call without it. If you cannot
  write that question, the task does not belong in `confirm`.
- Never put something in `confirm` because you are done with it, want a review,
  or want the user to look at it. Leave the task where it is and tell the user in
  the conversation.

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
- Remove: `delete_task` deletes the task and its comments. Delivered tasks are
  removed (the board keeps no Done column); ask before deleting a task that was
  not completed or that the user may want to keep.

## Status semantics

- `confirm` (待确认) is a **blocking gate**: the task cannot continue until a
  human answers or approves something. An agent may move a task to `confirm`
  only when it needs a human decision to proceed, must pass `question` (the
  decision to be made), and the tool adds it as a comment. It is never a "done,
  please review/sign off" state.
- Only the human's explicit confirmation lets a task leave `confirm`. Never move
  a task out of `confirm` on your own; after the user confirms in the
  conversation, move it to `todo` (queued) or `in-progress` (continuing now).
- There is no Done column and completed data is not kept. When a task's work is
  finished and delivered, add a short completion comment and delete the task
  with `delete_task` — do not move it to `confirm` and do not leave it in
  `in-progress`. Do not delete tasks the user still needs; ask if removal is
  unclear.
- Normal flow: `confirm` (human input needed) → `todo` (confirmed/queued) →
  `in-progress` (being worked on) → removed when delivered.

## Conventions

- Keep ids as written; never invent or rewrite `id`, `created`, or `updated`.
- Columns are `confirm`, `todo`, and `in-progress`, in that order; the headings
  `## Awaiting Confirmation`, `## To Do`, and `## In Progress` are
  authoritative. New tasks default to `todo`.
- Do not hand-edit `#### Comments`; use the tools so ids and timestamps stay
  consistent.
- Add a short comment when the state changes.
- `TaskBoard.md` belongs to the project; keep edits scoped to the requested task
  and leave unrelated lines alone.
- There is no Done column: a legacy `## Done` / `## Completed` section is
  deleted by the one-time board migration, so never write one.

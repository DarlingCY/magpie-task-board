---
name: taskboard
description: Read and update a project's TaskBoard.md task board (待确认 / 待办 / 进行中 with comments) through the taskboard MCP tools. Use when the user asks what is planned or in progress, wants a task added, started, finished, blocked on a decision, or removed, or wants a comment recorded on a task.
---

# Task board

Each project keeps its tasks in `TaskBoard.md` at the project root. The
`taskboard` MCP server reads and writes that file; the web board shows the same
file.

## The one rule to get right

Agents express **intent**; the program performs the transition. You never write
a status:

- `create_task` and `update_task` have no `status` argument, and `move_task` no
  longer exists. Use `start_task`, `request_confirmation`, and `complete_task`.
- Finished work is NEVER 待确认 (`confirm`). There is no Done column: when a
  task is delivered, call `complete_task`, which removes it.
- 待确认 is only for a task **blocked on a human decision** before it can
  continue. `request_confirmation` requires `question` (the concrete question
  the human must answer) and records it as a comment. If you cannot write that
  question, the task does not belong in 待确认.
- Never request confirmation because you are done with a task, want a review,
  or want the user to look at it. Finish it with `complete_task`, or leave it in
  进行中 and tell the user in the conversation.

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

## Tools

The server has ten tools: `list_projects`, `get_board`, `create_project`,
`create_task`, `update_task`, `add_comment`, `delete_task`, and the three
intent tools `start_task`, `request_confirmation`, `complete_task`.

- Read: `get_board` returns the three columns (`confirm`, `todo`,
  `in-progress`) with ids, priority, descriptions, and comments.
- Add: `create_task` (title required; a new task always lands in 待办).
- Edit: `update_task` changes title, description, or priority, nothing else.
  Omitted fields stay unchanged.
- Comments: `add_comment` (append-only for you; the user removes comments on
  the board).
- Remove: `delete_task` deletes the task and its comments. Use it when the user
  asks to drop a task; delivered work goes through `complete_task` instead.

## Intent and transitions

| Call | Transition |
| --- | --- |
| `start_task` | 待办 → 进行中. On a task already in 进行中 it is a no-op and returns the task. |
| `start_task` with `userConfirmed: true` | 待确认 → 进行中, only after the user actually confirmed. |
| `request_confirmation` (`question` required) | 待办 / 进行中 → 待确认; a task already in 待确认 stays there. The question is recorded as a comment. |
| `complete_task` (`summary` optional) | 进行中 → the task is deleted; `summary` is only echoed back in the result. Rejected from 待办 ("start it first") and from 待确认 ("waiting for the user's confirmation"). |

- `start_task` on a 待确认 task without `userConfirmed: true` is an error: the
  task is waiting for the user, not for you. Pass `userConfirmed: true` only
  when the user has confirmed in the conversation or on the board; never assert
  it on your own.
- The user's confirmation is the only thing that lets a task leave 待确认.
  Then `start_task` with `userConfirmed: true` resumes it in 进行中, or it goes
  back to 待办 on the web board if the user wants it queued.
- `complete_task` is how delivered work leaves the board; there is no column
  that keeps it. Report the delivery in the conversation.

## 待确认 does not lock the task

While a task waits in 待确认 you may still `get_board` it, add and delete
comments, and edit its title, description, or priority with `update_task` —
you may need to analyse the comments. Record that analysis as a comment, or
refine the pending decision with another `request_confirmation`. Only the
user's confirmation lets the task leave 待确认 (see above).

## Status semantics

- `confirm` (待确认) is a **blocking gate**: the task cannot continue until a
  human answers or approves something. It is never a "done, please
  review/sign off" state.
- `todo` (待办) is ready work nobody has started; `in-progress` (进行中) is
  being worked on now.
- There is no Done column and completed data is not kept. When a task's work is
  finished and delivered, call `complete_task` — do not leave it in 进行中 and
  do not park it in 待确认.
- Normal flow: 待办 → 进行中 → `complete_task` (removed). A blocker sends it
  进行中 → 待确认 → (user confirms) → 进行中.
- Do not delete tasks the user still needs; ask if removal is unclear.

## Conventions

- Keep ids as written; never invent or rewrite `id`, `created`, or `updated`.
- Columns are `confirm`, `todo`, and `in-progress`, in that order; the headings
  `## Awaiting Confirmation`, `## To Do`, and `## In Progress` are
  authoritative. New tasks default to `todo`.
- Do not hand-edit `#### Comments`; use the tools so ids and timestamps stay
  consistent.
- Add a short comment when you start a task or have something to report;
  `request_confirmation` records its own question for you.
- `TaskBoard.md` belongs to the project; keep edits scoped to the requested task
  and leave unrelated lines alone.
- There is no Done column: a legacy `## Done` / `## Completed` section is
  deleted by the one-time board migration, so never write one.

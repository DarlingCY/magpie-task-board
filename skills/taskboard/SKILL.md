---
name: taskboard
description: Read and update a project's TaskBoard.md task board (待确认 / 待办 / 进行中 / 待验收 with comments) through the taskboard MCP tools. Use when the user asks what is planned or in progress, wants a task added, started, delivered for acceptance, rejected for rework, confirmed, completed after acceptance, blocked on a decision, or removed, or wants a comment recorded on a task.
---

# Task board

Each project keeps its tasks in `TaskBoard.md` at the project root. The
`taskboard` MCP server reads and writes that file; the web board shows the same
file.

## The one rule to get right

Agents express **intent**; the program performs the transition. You never write
a status:

- `create_task` and `update_task` have no `status` argument, and `move_task` no
  longer exists. Use the six intent tools `start_task`,
  `request_confirmation`, `confirm_task`, `submit_task`, `reject_task`, and
  `complete_task`.
- Finished work is NEVER 待确认 (`confirm`). When a task is delivered, call
  `submit_task`: it moves the task to 待验收 (`acceptance`, Awaiting
  Acceptance) and keeps the task, its comments and its screenshots on the
  board for the user to accept.
- When the user rejects delivered work or asks to send it back, call
  `reject_task` with a required non-empty `comment`: it moves the task from
  待验收 to 进行中, records the comment on the task in the same write, keeps the
  task, and releases it for fixes. It has no `userConfirmed` argument. After
  rework, deliver it again with `submit_task`.
- 待确认 is only for a task **blocked on a human decision** before it can
  continue. `request_confirmation` requires `question` (the concrete question
  the human must answer) and records it as a comment. If you cannot write that
  question, the task does not belong in 待确认.
- Never request confirmation because you are done with a task, want a review,
  or want the user to look at it. Deliver it with `submit_task`, or leave it in
  进行中 and tell the user in the conversation.
- `complete_task` only after the user explicitly accepts delivered work in
  待验收: it deletes the task and its comments from the board. Set
  `userConfirmed: true` only then; never assume acceptance. When the user
  rejects delivered work, use `reject_task`, not `complete_task`.
- `delete_task` is only for when the user explicitly asks to delete a task,
  independent of acceptance. Delivered work stays on the board in 待验收 until
  the user accepts it and you call `complete_task`, or rejects it and you call
  `reject_task` to send it back for fixes.

## Find the board

- `list_projects` returns the registered project folders and their task
  counts (`confirm`, `todo`, `in-progress`, `acceptance`, `total`).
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

The server has thirteen tools: `list_projects`, `get_board`, `create_project`,
`create_task`, `update_task`, `add_comment`, `delete_task`, and the six intent
tools `start_task`, `request_confirmation`, `confirm_task`, `submit_task`,
`reject_task`, `complete_task`.

- Read: `get_board` returns the four columns (`confirm`, `todo`,
  `in-progress`, `acceptance`) with ids, priority, descriptions, and comments.
- Add: `create_task` (title required; a new task always lands in 待办; tasks
  cannot be created in 待验收).
- Edit: `update_task` changes title, description, or priority, nothing else.
  Omitted fields stay unchanged.
- Comments: `add_comment` (append-only for you; the user removes comments on
  the board).
- Remove: `delete_task` deletes the task and its comments. Use it only when the
  user explicitly asks to delete a task; delivered work goes through
  `submit_task` to 待验收 and stays there until the user accepts it, when
  `complete_task` removes it, or rejects it, when `reject_task` sends it back
  to 进行中.

## Intent and transitions

| Call | Transition |
| --- | --- |
| `start_task` | 待办 → 进行中. On a task already in 进行中 it is a no-op and returns the task. Rejected in 待确认 and 待验收. |
| `request_confirmation` (`question` required) | 待办 / 进行中 → 待确认; a task already in 待确认 stays there. The question is recorded as a comment. Rejected in 待验收. |
| `confirm_task` (`userConfirmed: true` required; `comment` optional) | 待确认 → 待办, only after the user actually answered the pending question; the optional comment records the user's answer. Only applies to a task in 待确认; rejected in 待办, 进行中 and 待验收. |
| `submit_task` (`summary` optional) | 进行中 → 待验收 (`acceptance`); the task, its comments and screenshots are kept, and `summary` is only echoed back in the result. Calling it again on a task already in 待验收 leaves it unchanged. Rejected from 待办 (start it first) and from 待确认 (confirm it with `confirm_task`, then start it). |
| `reject_task` (`comment` required) | 待验收 → 进行中, when the user rejects the delivered work or asks to send it back. The non-empty comment is recorded as a task comment in the same write; the task is kept (not deleted). Rejected in 待办, 待确认 and 进行中. After rework, `submit_task` delivers it again. |
| `complete_task` (`userConfirmed: true` required) | 待验收 → removed: deletes the task and its comments and returns `{ deleted: true, task }`. Only after the user explicitly accepts the delivered work; never assume acceptance. Managed screenshots are removed only when this was their last reference. Rejected in 待办, 待确认 and 进行中, and when confirmation is missing or false. |

- `start_task` on a 待确认 task is an error pointing at `confirm_task`: the
  task is waiting for the user, not for you. `start_task` no longer takes
  `userConfirmed`; a legacy `userConfirmed` argument returns a migration
  error saying the same.
- The user's confirmation is the only thing that lets a task leave 待确认.
  Call `confirm_task` with `userConfirmed: true` (its optional comment records
  the user's answer); the task returns to 待办, and `start_task` resumes it in
  进行中. Never assert `userConfirmed` on your own.
- A task in 待验收 is delivered work waiting for the user: repeating
  `submit_task` is a no-op, while `start_task`, `request_confirmation` and
  `confirm_task` are rejected. It leaves 待验收 only when the user accepts it
  (`complete_task`) or rejects it for fixes (`reject_task` with a required
  `comment`). Leave it there and report the delivery in the conversation until
  the user responds.
- When the user rejects delivered work or asks to send it back, call
  `reject_task` with a non-empty `comment`: it moves the task 待验收 → 进行中,
  records the comment on the task, and keeps the task for further work. It has
  no `userConfirmed` argument. After rework, call `submit_task` again to
  deliver it. On the web board the user does the same with 打回, which also
  requires a comment; manual drag or edit out of 待验收 is blocked.
- `complete_task` is the acceptance sign-off: it removes a 待验收 task from
  the board only with `userConfirmed: true` after the user explicitly accepts,
  and it deletes the task with its comments (managed screenshots only when this
  was their last reference). Never call it to deliver work; that is
  `submit_task`, and when the user rejects delivered work, use `reject_task`,
  not `complete_task` or `delete_task`.

## 待确认 does not lock the task

While a task waits in 待确认 you may still `get_board` it, add a comment with
`add_comment`, and edit its title, description, or priority with `update_task`
— you may need to analyse the comments. Record that analysis as a comment, or
refine the pending decision with another `request_confirmation`. Only the
user's confirmation lets the task leave 待确认, via `confirm_task` (see
above).

## Status semantics

- `confirm` (待确认) is a **blocking gate**: the task cannot continue until a
  human answers or approves something. It is never a "done, please
  review/sign off" state.
- `todo` (待办) is ready work nobody has started; `in-progress` (进行中) is
  being worked on now.
- `acceptance` (待验收, Awaiting Acceptance) keeps delivered work for the user
  to accept or reject. The task, its comments and screenshots are kept. On the
  web board a task can enter 待验收 only from 进行中 (new tasks cannot be
  created there); it can only leave acceptance through 打回, which requires a
  comment and moves it to 进行中, while manual drag or edit out of acceptance
  is blocked. From the agent surface, `reject_task` with a required `comment`
  moves it 待验收 → 进行中 for fixes and `submit_task` delivers it again after
  rework. Once the user accepts it, `complete_task` with `userConfirmed: true`
  deletes the task.
- When a task's work is finished and delivered, call `submit_task` — do not
  leave it in 进行中 and do not park it in 待确认.
- Normal flow: 待办 → 进行中 → `submit_task` → 待验收 → (the user accepts) →
  `complete_task` (deleted). If the user rejects delivered work, the loop is
  进行中 → 待验收 → (the user rejects) → `reject_task` (comment required) →
  进行中 → fix → `submit_task` again. A blocker sends it 进行中 → 待确认 → (the
  user confirms) → `confirm_task` → 待办 → `start_task` → 进行中.
- `delete_task` only when the user explicitly asks to delete a task;
  `complete_task` only after the user accepts delivered work. Do not delete
  tasks the user still needs.

## Conventions

- Keep ids as written; never invent or rewrite `id`, `created`, or `updated`.
- Columns are `confirm`, `todo`, `in-progress`, and `acceptance`, in that
  order; the headings `## Awaiting Confirmation`, `## To Do`,
  `## In Progress`, and `## Awaiting Acceptance` are authoritative. New tasks
  default to `todo`.
- Do not hand-edit `#### Comments`; use the tools so ids and timestamps stay
  consistent.
- Add a short comment when you start a task or have something to report;
  `request_confirmation` records its own question for you.
- `TaskBoard.md` belongs to the project; keep edits scoped to the requested task
  and leave unrelated lines alone.
- There is no Done column: never write one. A legacy `## Done` / `## Completed`
  section is handled by the one-time board migration.

import { BoardError, type TaskStatus } from "./types.ts";

/** What an agent asks for; the transition itself is planned here. */
export type WorkflowAction =
  | "start"
  | "request_confirmation"
  | "confirm"
  | "complete";

export interface WorkflowContext {
  /**
   * The agent asserts the user confirmed the pending question in the
   * conversation or on the board. Required to leave `confirm`.
   */
  userConfirmed?: boolean;
  /** The concrete question/decision the user must answer (request_confirmation). */
  question?: string;
  /** The user's confirmation answer or decision to record (confirm). */
  comment?: string;
}

export interface TransitionPlan {
  /** Status to move the task to; absent when the status stays unchanged. */
  status?: TaskStatus;
  /** The task is removed from the board (completed work is not kept). */
  delete?: boolean;
  /** Comment to record on the task before the move. */
  comment?: string;
}

const NOT_STARTED =
  "Cannot complete a task that has not been started: call start_task first, then complete_task when the work is delivered.";

const AWAITING_USER =
  "Cannot complete a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true (confirm -> todo), then start_task (todo -> in-progress), and finally complete_task.";

const CONFIRM_NEEDS_USER =
  "Cannot start a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true; it moves the task back to todo, and only then does start_task enter work. Never confirm or start it on your own. get_board, add_comment and update_task still work while it waits.";

const CONFIRM_NEEDS_QUESTION =
  "request_confirmation needs `question`: the concrete question or options the user must answer. Confirm is a gate for a human decision and never a done state; delivered work is completed with complete_task.";

const CONFIRM_ONLY_IN_CONFIRM =
  "confirm_task only applies to a task waiting in confirm: a todo task is already queued (start_task), and an in-progress task is already being worked on.";

const CONFIRM_TASK_NEEDS_USER =
  "Cannot move a task out of confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true and, when useful, their answer as `comment`; never confirm on your own.";

/**
 * Plans an agent-intent transition on the task state machine. Pure: it reads
 * the current status and returns what the store should apply, or throws a
 * BoardError explaining the next step.
 *
 * - start: todo -> in-progress; in-progress -> no-op; confirm is rejected
 *   with a pointer to confirm_task (a confirmed task lands in todo first).
 * - request_confirmation: todo/in-progress -> confirm; confirm stays confirm.
 *   `question` is required and is recorded as a comment.
 * - confirm: confirm -> todo only, with `userConfirmed: true`; `comment`
 *   records the user's answer. This is the only way out of confirm.
 * - complete: in-progress -> the task is deleted; todo and confirm are rejected.
 */
export function planTransition(
  current: TaskStatus,
  action: WorkflowAction,
  context: WorkflowContext = {},
): TransitionPlan {
  switch (action) {
    case "start": {
      if (current === "in-progress") return {};
      if (current === "todo") return { status: "in-progress" };
      throw new BoardError("invalid", CONFIRM_NEEDS_USER);
    }
    case "request_confirmation": {
      const question = context.question?.trim();
      if (!question) {
        throw new BoardError("invalid", CONFIRM_NEEDS_QUESTION);
      }
      return current === "confirm"
        ? { comment: question }
        : { status: "confirm", comment: question };
    }
    case "confirm": {
      if (current !== "confirm") {
        throw new BoardError("invalid", CONFIRM_ONLY_IN_CONFIRM);
      }
      if (context.userConfirmed !== true) {
        throw new BoardError("invalid", CONFIRM_TASK_NEEDS_USER);
      }
      const comment = context.comment?.trim();
      return comment ? { status: "todo", comment } : { status: "todo" };
    }
    case "complete": {
      if (current === "in-progress") return { delete: true };
      throw new BoardError(
        "invalid",
        current === "todo" ? NOT_STARTED : AWAITING_USER,
      );
    }
  }
}

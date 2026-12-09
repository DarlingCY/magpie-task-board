import { BoardError, type TaskStatus } from "./types.ts";

/** What an agent asks for; the transition itself is planned here. */
export type WorkflowAction = "start" | "request_confirmation" | "complete";

export interface WorkflowContext {
  /**
   * The agent asserts the user confirmed the pending question in the
   * conversation or on the board. Only then may a task leave `confirm`.
   */
  userConfirmed?: boolean;
  /** The concrete question/decision the user must answer (request_confirmation). */
  question?: string;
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
  "Cannot complete a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then start_task with userConfirmed: true and finish the work.";

const CONFIRM_NEEDS_USER =
  "Task is waiting in confirm for the user's decision. Get their answer first, then call start_task with userConfirmed: true; never move a task out of confirm on your own. get_board, add_comment and update_task still work while it waits.";

const CONFIRM_NEEDS_QUESTION =
  "request_confirmation needs `question`: the concrete question or options the user must answer. Confirm is a gate for a human decision and never a done state; delivered work is completed with complete_task.";

/**
 * Plans an agent-intent transition on the task state machine. Pure: it reads
 * the current status and returns what the store should apply, or throws a
 * BoardError explaining the next step.
 *
 * - start: todo -> in-progress; in-progress -> no-op; confirm -> in-progress
 *   only with `userConfirmed: true`.
 * - request_confirmation: todo/in-progress -> confirm; confirm stays confirm.
 *   `question` is required and is recorded as a comment.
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
      if (!context.userConfirmed) {
        throw new BoardError("invalid", CONFIRM_NEEDS_USER);
      }
      return { status: "in-progress" };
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
    case "complete": {
      if (current === "in-progress") return { delete: true };
      throw new BoardError(
        "invalid",
        current === "todo" ? NOT_STARTED : AWAITING_USER,
      );
    }
  }
}

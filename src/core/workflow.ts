import { BoardError, type TaskStatus } from "./types.ts";

/** What an agent asks for; the transition itself is planned here. */
export type WorkflowAction =
  | "start"
  | "submit"
  | "reject"
  | "request_confirmation"
  | "confirm"
  | "complete";

export interface WorkflowContext {
  /**
   * The agent asserts the user confirmed the pending question or accepted the
   * delivered work. Required to leave `confirm` and to complete `acceptance`.
   */
  userConfirmed?: boolean;
  /** The concrete question/decision the user must answer (request_confirmation). */
  question?: string;
  /** The user's confirmation answer or decision to record (confirm), or the rejection reason (reject). */
  comment?: string;
}

export interface TransitionPlan {
  /** Status to move the task to; absent when the status stays unchanged. */
  status?: TaskStatus;
  /** The task is removed from the board after the user accepted it. */
  delete?: boolean;
  /** Comment to record on the task before the move. */
  comment?: string;
}

const NOT_STARTED =
  "Cannot complete a task that has not been started: call start_task first, then submit_task when the work is delivered, wait for the user's acceptance confirmation, and only then call complete_task with userConfirmed: true.";

const NOT_SUBMITTED =
  "Cannot complete a task still in progress: the delivered work has not been submitted for user acceptance yet. Call submit_task first, wait for the user to confirm acceptance, then call complete_task with userConfirmed: true.";

const AWAITING_USER =
  "Cannot complete a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true (confirm -> todo), start_task (todo -> in-progress), submit_task (in-progress -> acceptance), and finally complete_task with userConfirmed: true after the user accepts.";

const COMPLETE_NEEDS_ACCEPTANCE =
  "Cannot complete a task awaiting acceptance: the user has not accepted the delivered work yet. Wait for the user's acceptance confirmation, then call complete_task with userConfirmed: true; never assert userConfirmed on your own. If the user rejects the delivered work, call reject_task with the required comment to return it to in-progress instead.";

const SUBMIT_NOT_STARTED =
  "Cannot submit a task that has not been started: call start_task first, then submit_task when the work is delivered for user acceptance.";

const SUBMIT_AWAITING_CONFIRM =
  "Cannot submit a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true (confirm -> todo), start_task (todo -> in-progress), and finally submit_task.";

const CONFIRM_NEEDS_USER =
  "Cannot start a task waiting in confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true; it moves the task back to todo, and only then does start_task enter work. Never confirm or start it on your own. get_board, add_comment and update_task still work while it waits.";

const CONFIRM_NEEDS_QUESTION =
  "request_confirmation needs `question`: the concrete question or options the user must answer. Confirm is a gate for a human decision and never a done state; delivered work is submitted with submit_task and completed with complete_task after the user accepts.";

const CONFIRM_ONLY_IN_CONFIRM =
  "confirm_task only applies to a task waiting in confirm: a todo task is already queued (start_task), an in-progress task is already being worked on, and an acceptance task has been delivered and waits for the user.";

const CONFIRM_TASK_NEEDS_USER =
  "Cannot move a task out of confirm: the user has not confirmed yet. Wait for their answer, then call confirm_task with userConfirmed: true and, when useful, their answer as `comment`; never confirm on your own.";

const ACCEPTANCE_CANNOT_START =
  "Cannot start a task awaiting acceptance: it was delivered and is waiting for the user. If the user rejects the delivered work, call reject_task with the required comment to return it to in-progress; otherwise wait for acceptance.";

const ACCEPTANCE_CANNOT_REQUEST_CONFIRMATION =
  "Cannot request confirmation for a task awaiting acceptance: it was delivered and is waiting for the user. If the user rejects the delivered work, call reject_task with the required comment to return it to in-progress; otherwise wait for acceptance.";

const REJECT_NOT_IN_ACCEPTANCE =
  "reject_task only applies to a task waiting in acceptance: todo tasks have not been delivered (use start_task then submit_task), in-progress tasks are already being worked on, and confirm tasks need confirm_task.";

const REJECT_NEEDS_COMMENT =
  "reject_task requires `comment`: explain why the delivered work was rejected and what needs changing; it is recorded as a task comment and moves the task back to in-progress.";

/**
 * Plans an agent-intent transition on the task state machine. Pure: it reads
 * the current status and returns what the store should apply, or throws a
 * BoardError explaining the next step.
 *
 * - start: todo -> in-progress; in-progress -> no-op; confirm and acceptance
 *   are rejected (acceptance points at the human board).
 * - submit: in-progress -> acceptance; acceptance -> no-op; todo points at
 *   start_task and confirm at confirm_task.
 * - reject: acceptance -> in-progress with a required comment (the rejection
 *   reason) recorded on the task; todo, confirm and in-progress are rejected.
 * - request_confirmation: todo/in-progress -> confirm; confirm stays confirm;
 *   acceptance is rejected (use reject_task if the user rejects delivery).
 *   `question` is required and is recorded as a comment.
 * - confirm: confirm -> todo only, with `userConfirmed: true`; `comment`
 *   records the user's answer. This is the only way out of confirm.
 * - complete: acceptance -> delete only with `userConfirmed: true` (the user
 *   accepted the delivered work); acceptance without confirmation, todo,
 *   in-progress and confirm are rejected.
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
      if (current === "acceptance") {
        throw new BoardError("invalid", ACCEPTANCE_CANNOT_START);
      }
      throw new BoardError("invalid", CONFIRM_NEEDS_USER);
    }
    case "submit": {
      if (current === "in-progress") return { status: "acceptance" };
      if (current === "acceptance") return {};
      if (current === "todo") {
        throw new BoardError("invalid", SUBMIT_NOT_STARTED);
      }
      throw new BoardError("invalid", SUBMIT_AWAITING_CONFIRM);
    }
    case "reject": {
      if (current !== "acceptance") {
        throw new BoardError("invalid", REJECT_NOT_IN_ACCEPTANCE);
      }
      const comment = context.comment?.trim();
      if (!comment) {
        throw new BoardError("invalid", REJECT_NEEDS_COMMENT);
      }
      return { status: "in-progress", comment };
    }
    case "request_confirmation": {
      if (current === "acceptance") {
        throw new BoardError("invalid", ACCEPTANCE_CANNOT_REQUEST_CONFIRMATION);
      }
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
      if (current === "todo") {
        throw new BoardError("invalid", NOT_STARTED);
      }
      if (current === "confirm") {
        throw new BoardError("invalid", AWAITING_USER);
      }
      if (current === "in-progress") {
        throw new BoardError("invalid", NOT_SUBMITTED);
      }
      if (context.userConfirmed !== true) {
        throw new BoardError("invalid", COMPLETE_NEEDS_ACCEPTANCE);
      }
      return { delete: true };
    }
  }
}

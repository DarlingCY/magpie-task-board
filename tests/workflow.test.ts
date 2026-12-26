import { describe, expect, test } from "bun:test";
import { BoardError } from "../src/core/types.ts";
import { planTransition } from "../src/core/workflow.ts";

type Status = "confirm" | "todo" | "in-progress" | "acceptance";
type Action =
  | "start"
  | "submit"
  | "reject"
  | "request_confirmation"
  | "confirm"
  | "complete";

function planError(
  current: Status,
  action: Action,
  context: { userConfirmed?: boolean; question?: string; comment?: string } = {},
): BoardError {
  try {
    planTransition(current, action, context);
  } catch (error) {
    expect(error).toBeInstanceOf(BoardError);
    expect((error as BoardError).code).toBe("invalid");
    return error as BoardError;
  }
  throw new Error(`Expected ${action} from ${current} to be rejected.`);
}

describe("planTransition", () => {
  test("start moves todo to in-progress", () => {
    expect(planTransition("todo", "start")).toEqual({ status: "in-progress" });
  });

  test("start on an in-progress task is a no-op", () => {
    expect(planTransition("in-progress", "start")).toEqual({});
    expect(planTransition("in-progress", "start", { userConfirmed: true })).toEqual(
      {},
    );
  });

  test("start rejects a task waiting in confirm, even with userConfirmed", () => {
    const blocked = planError("confirm", "start");
    expect(blocked.message).toContain("confirm_task");

    expect(
      planError("confirm", "start", { userConfirmed: true }).message,
    ).toContain("confirm_task");
  });

  test("start rejects a task awaiting acceptance and points at reject_task", () => {
    const blocked = planError("acceptance", "start");
    expect(blocked.message).toContain("acceptance");
    expect(blocked.message).toContain("reject_task");
    expect(blocked.message).toContain("in-progress");
  });

  test("submit sends in-progress work to acceptance and is a no-op there", () => {
    expect(planTransition("in-progress", "submit")).toEqual({
      status: "acceptance",
    });
    expect(planTransition("acceptance", "submit")).toEqual({});
  });

  test("submit rejects todo and confirm tasks with the next step", () => {
    expect(planError("todo", "submit").message).toContain("start_task");
    expect(planError("confirm", "submit").message).toContain("confirm_task");
  });

  test("reject sends acceptance back to in-progress and records the comment", () => {
    expect(
      planTransition("acceptance", "reject", {
        comment: "  Fix the header and add tests  ",
      }),
    ).toEqual({
      status: "in-progress",
      comment: "Fix the header and add tests",
    });
  });

  test("reject requires a non-empty comment", () => {
    for (const comment of [undefined, "", "   "]) {
      const error = planError("acceptance", "reject", { comment });
      expect(error.message).toContain("comment");
      expect(error.message).toContain("in-progress");
    }
  });

  test("reject rejects todo, confirm and in-progress tasks", () => {
    for (const current of ["todo", "confirm", "in-progress"] as const) {
      const error = planError(current, "reject", { comment: "Not accepted" });
      expect(error.message).toContain("acceptance");
    }
  });

  test("confirm requires the user's confirmation", () => {
    const missing = planError("confirm", "confirm");
    expect(missing.message).toContain("userConfirmed");

    expect(
      planError("confirm", "confirm", { userConfirmed: false }).message,
    ).toContain("userConfirmed");
  });

  test("confirm moves confirm back to todo and records the answer", () => {
    expect(planTransition("confirm", "confirm", { userConfirmed: true })).toEqual({
      status: "todo",
    });
    expect(
      planTransition("confirm", "confirm", {
        userConfirmed: true,
        comment: "  继续执行  ",
      }),
    ).toEqual({ status: "todo", comment: "继续执行" });
  });

  test("confirm rejects todo, in-progress and acceptance tasks", () => {
    for (const current of ["todo", "in-progress", "acceptance"] as const) {
      const error = planError(current, "confirm", { userConfirmed: true });
      expect(error.message).toContain("confirm");
    }
  });

  test("request_confirmation requires a question", () => {
    const missing = planError("todo", "request_confirmation");
    expect(missing.message).toContain("question");

    expect(
      planError("todo", "request_confirmation", { question: "   " }).message,
    ).toContain("question");
  });

  test("request_confirmation parks todo and in-progress tasks with the question comment", () => {
    expect(
      planTransition("todo", "request_confirmation", {
        question: "  Ship on Friday?  ",
      }),
    ).toEqual({ status: "confirm", comment: "Ship on Friday?" });

    expect(
      planTransition("in-progress", "request_confirmation", {
        question: "Ship on Friday?",
      }),
    ).toEqual({ status: "confirm", comment: "Ship on Friday?" });
  });

  test("request_confirmation on a confirm task keeps it there and records the new question", () => {
    expect(
      planTransition("confirm", "request_confirmation", {
        question: "Still on Friday?",
      }),
    ).toEqual({ comment: "Still on Friday?" });
  });

  test("request_confirmation rejects a task awaiting acceptance and points at reject_task", () => {
    const error = planError("acceptance", "request_confirmation", {
      question: "Ship on Friday?",
    });
    expect(error.message).toContain("acceptance");
    expect(error.message).toContain("reject_task");
    expect(error.message).toContain("in-progress");
  });

  test("complete deletes an acceptance task only after the user accepted it", () => {
    expect(
      planTransition("acceptance", "complete", { userConfirmed: true }),
    ).toEqual({ delete: true });
  });

  test("complete without the user's acceptance is rejected", () => {
    for (const context of [{}, { userConfirmed: false }]) {
      const error = planError("acceptance", "complete", context);
      expect(error.message).toContain("userConfirmed");
      expect(error.message).toContain("acceptance");
    }
  });

  test("complete rejects in-progress tasks and points at submit_task", () => {
    const error = planError("in-progress", "complete", { userConfirmed: true });
    expect(error.message).toContain("submit_task");
    expect(error.message).toContain("acceptance");
  });

  test("complete rejects a task that was never started", () => {
    const error = planError("todo", "complete", { userConfirmed: true });
    expect(error.message).toContain("start_task");
    expect(error.message).toContain("submit_task");
  });

  test("complete rejects a task waiting in confirm and points at confirm_task", () => {
    const error = planError("confirm", "complete", { userConfirmed: true });
    expect(error.message).toContain("confirm_task");
    expect(error.message).toContain("acceptance");
  });
});

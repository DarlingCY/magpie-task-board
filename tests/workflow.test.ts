import { describe, expect, test } from "bun:test";
import { planTransition } from "../src/core/workflow.ts";
import { BoardError } from "../src/core/types.ts";

type Status = "confirm" | "todo" | "in-progress";
type Action = "start" | "request_confirmation" | "confirm" | "complete";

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

  test("confirm rejects todo and in-progress tasks", () => {
    for (const current of ["todo", "in-progress"] as const) {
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

  test("complete deletes an in-progress task", () => {
    expect(planTransition("in-progress", "complete")).toEqual({ delete: true });
  });

  test("complete rejects a task that was never started", () => {
    const error = planError("todo", "complete");
    expect(error.message).toContain("start_task");
  });

  test("complete rejects a task waiting in confirm and points at confirm_task", () => {
    const error = planError("confirm", "complete");
    expect(error.message).toContain("confirm_task");
  });
});

import { describe, expect, test } from "bun:test";
import { planTransition } from "../src/core/workflow.ts";
import { BoardError } from "../src/core/types.ts";

function planError(
  current: "confirm" | "todo" | "in-progress",
  action: "start" | "request_confirmation" | "complete",
  context: { userConfirmed?: boolean; question?: string } = {},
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

  test("start leaves confirm only with userConfirmed", () => {
    const blocked = planError("confirm", "start");
    expect(blocked.message).toContain("userConfirmed");
    expect(blocked.message).toContain("start_task");

    expect(planError("confirm", "start", { userConfirmed: false }).message).toContain(
      "userConfirmed",
    );

    expect(planTransition("confirm", "start", { userConfirmed: true })).toEqual({
      status: "in-progress",
    });
  });

  test("request_confirmation requires a question", () => {
    const missing = planError("todo", "request_confirmation");
    expect(missing.message).toContain("question");

    expect(planError("todo", "request_confirmation", { question: "   " }).message).toContain(
      "question",
    );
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

  test("complete rejects a task waiting in confirm", () => {
    const error = planError("confirm", "complete");
    expect(error.message).toContain("confirm");
    expect(error.message).toContain("userConfirmed");
  });
});

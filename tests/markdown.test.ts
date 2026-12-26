import { describe, expect, test } from "bun:test";
import {
  createEmptyBoard,
  parseBoard,
  parseBoardTitle,
  serializeBoard,
  summarizeBoard,
} from "../src/core/markdown.ts";

const NOW = "2026-12-08T12:00:00.000Z";

const SAMPLE = `# Launch Plan

Notes for the team.

## To Do

### Write docs
- id: \`t_0001\`
- priority: high
- created: 2026-12-01T08:00:00.000Z
- updated: 2026-12-02T09:30:00.000Z

Explain the public API.

#### Comments

- **2026-12-01T10:00:00.000Z** — Looks good
  Please add examples.
- Needs a screenshot

## In Progress

### Build UI
- id: \`t_0002\`
- priority: medium
- created: 2026-12-02T08:00:00.000Z
- updated: 2026-12-02T08:00:00.000Z

## Done

### Kickoff
- id: \`t_0003\`
- created: 2026-12-01T07:00:00.000Z
- updated: 2026-12-01T07:00:00.000Z
`;

describe("TaskBoard.md format", () => {
  test("parses columns, metadata, descriptions and comments", () => {
    const board = parseBoard(SAMPLE, { now: NOW });
    expect(board.title).toBe("Launch Plan");
    expect(board.intro).toBe("Notes for the team.");
    expect(board.tasks.map((task) => task.status)).toEqual(["todo", "in-progress"]);

    const docs = board.tasks[0]!;
    expect(docs.title).toBe("Write docs");
    expect(docs.priority).toBe("high");
    expect(docs.description).toBe("Explain the public API.");
    expect(docs.comments).toHaveLength(2);
    expect(docs.comments[0]!.body).toBe("Looks good\nPlease add examples.");
    expect(docs.comments[1]!.createdAt).toBe(NOW);
  });

  test("drops the retired Done section without absorbing it", () => {
    const board = parseBoard(SAMPLE, { now: NOW });
    expect(board.tasks.map((task) => task.title)).toEqual([
      "Write docs",
      "Build UI",
    ]);

    const rendered = serializeBoard(board);
    expect(rendered).not.toContain("## Done");
    expect(rendered).not.toContain("Kickoff");
    expect(rendered).toContain("## Awaiting Confirmation");
  });

  test("skips a leading Done section and unknown columns", () => {
    const source = `# Old Board

Intro stays.

## Done

### Finished
- id: \`TASK-9\`

Gone forever.

## Archived

### Shelved
- id: \`TASK-8\`

## To Do

### Remaining
- id: \`TASK-2\`
`;
    const board = parseBoard(source, { now: NOW });
    expect(board.intro).toBe("Intro stays.");
    expect(board.tasks.map((task) => [task.title, task.status])).toEqual([
      ["Remaining", "todo"],
    ]);

    const rendered = serializeBoard(board);
    expect(rendered).not.toContain("Finished");
    expect(rendered).not.toContain("Shelved");
    expect(rendered).not.toContain("## Archived");
  });

  test("parses Awaiting Confirmation and its aliases", () => {
    for (const heading of [
      "Awaiting Confirmation",
      "Confirm",
      "Needs confirmation",
      "Pending Confirmation",
      "待确认",
    ]) {
      const board = parseBoard(`## ${heading}\n\n### Check\n`, { now: NOW });
      expect(board.tasks[0]!.status).toBe("confirm");
    }

    const board = parseBoard("## 待确认\n\n### A\n\n## To Do\n\n### B\n", {
      now: NOW,
    });
    expect(board.tasks.map((task) => task.status)).toEqual(["confirm", "todo"]);
  });

  test("parses Awaiting Acceptance and its aliases", () => {
    for (const heading of [
      "Awaiting Acceptance",
      "Acceptance",
      "Needs Acceptance",
      "Pending Acceptance",
      "待验收",
    ]) {
      const board = parseBoard(`## ${heading}\n\n### Delivered\n`, { now: NOW });
      expect(board.tasks[0]!.status).toBe("acceptance");
    }
  });

  test("parses Chinese column headings and writes the acceptance column last", () => {
    const board = parseBoard(`# 中文看板
## 待确认
### A
## 待办
### B
## 处理中
### C
## 待验收
### D
- priority: high

等待用户验收。

#### Comments
- **2026-12-01T10:00:00.000Z** — Ready
`, { now: NOW });
    expect(board.tasks.map((task) => [task.title, task.status])).toEqual([
      ["A", "confirm"],
      ["B", "todo"],
      ["C", "in-progress"],
      ["D", "acceptance"],
    ]);
    expect(
      parseBoard("## 进行中\n\n### E\n", { now: NOW }).tasks[0]!.status,
    ).toBe("in-progress");

    const rendered = serializeBoard(board);
    expect([...rendered.matchAll(/^## (.+)$/gm)].map((match) => match[1])).toEqual([
      "Awaiting Confirmation",
      "To Do",
      "In Progress",
      "Awaiting Acceptance",
    ]);
    expect(rendered).not.toContain("## 待验收");
    const again = parseBoard(rendered, { now: NOW });
    expect(again).toEqual(board);
    expect(again.tasks[3]!.description).toBe("等待用户验收。");
    expect(again.tasks[3]!.comments[0]!.body).toBe("Ready");
    expect(summarizeBoard(again).counts).toEqual({
      confirm: 1,
      todo: 1,
      "in-progress": 1,
      acceptance: 1,
    });
  });

  test("adds an empty acceptance column without changing existing tasks", () => {
    const board = parseBoard(SAMPLE, { now: NOW });
    const rendered = serializeBoard(board);
    expect(rendered).toContain("## Awaiting Acceptance\n");
    expect(parseBoard(rendered, { now: NOW })).toEqual(board);
    expect(rendered.endsWith("\n")).toBe(true);
    expect(rendered).not.toContain("status:");
  });

  test("assigns stable ids to hand-written tasks", () => {
    const source = `# Scratch

## To Do

### First
No metadata at all.

### Second
- id: t_custom
- estimate: 2d

More text.
`;
    const first = parseBoard(source, { now: NOW });
    const second = parseBoard(source, { now: NOW });
    expect(first.tasks[0]!.id).toBe("TASK-1");
    expect(second.tasks[0]!.id).toBe("TASK-1");
    expect(first.tasks[1]!.id).toBe("TASK-2");
    expect(
      parseBoard(serializeBoard(first), { now: NOW }).tasks.map((task) => task.id),
    ).toEqual(["TASK-1", "TASK-2"]);
    expect(first.tasks[1]!.extra).toEqual({ estimate: "2d" });
    expect(serializeBoard(first)).toContain("- estimate: 2d");
  });

  test("renumbers repeated ids and keeps comment text that starts with bold", () => {
    const source = `## Todo

### One
- id: t_same

#### Comments

- **important** this is not a timestamp
- **2026-12-01T10:00:00.000Z** — dated
### Two
- id: t_same
`;
    const board = parseBoard(source, { now: NOW });
    expect(board.tasks.map((task) => task.id)).toEqual(["TASK-1", "TASK-2"]);
    expect(board.tasks[0]!.comments[0]!.createdAt).toBe(NOW);
    expect(board.tasks[0]!.comments[0]!.body).toBe("**important** this is not a timestamp");
    expect(board.tasks[0]!.comments[1]!.createdAt).toBe("2026-12-01T10:00:00.000Z");
  });

  test("keeps date ids untouched beside legacy TASK ids", () => {
    const source = `## To Do

### New
- id: \`202612230001\`

### Legacy
- id: \`TASK-1\`

### Damaged date
- id: \`202613990001\`

### Missing
No id line.
`;
    const board = parseBoard(source, { now: NOW });
    expect(board.tasks.map((task) => task.id)).toEqual([
      "202612230001",
      "TASK-1",
      "TASK-2",
      "TASK-3",
    ]);

    const rendered = serializeBoard(board);
    expect(rendered).toContain("- id: \`202612230001\`");
    expect(rendered).toContain("- id: \`TASK-1\`");
    expect(parseBoard(rendered, { now: NOW })).toEqual(board);
    expect(parseBoard(rendered, { now: NOW }).tasks[0]!.id).toBe(
      "202612230001",
    );
  });

  test("round-trips multi-line svg fences in descriptions and comments", () => {
    const description = [
      "示意图：",
      "",
      "```svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120" viewBox="0 0 320 120">',
      '  <rect x="8" y="8" width="304" height="104" rx="12" fill="#eef2ff" />',
      '  <text x="160" y="68" text-anchor="middle" font-size="18" fill="#1f2937">预览</text>',
      "</svg>",
      "```",
      "",
      "围栏后仍可阅读。",
    ].join("\n");
    const comment = [
      "评论：",
      "```svg",
      '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">',
      '  <circle cx="20" cy="20" r="10" fill="#22c55e" />',
      "</svg>",
      "```",
    ].join("\n");
    const source = [
      "# SVG Board",
      "",
      "## To Do",
      "",
      "### Preview",
      "- id: `TASK-7`",
      "- priority: high",
      "",
      description,
      "",
      "#### Comments",
      "",
      "- **2026-12-01T10:00:00.000Z** — 评论：",
      "  ```svg",
      '  <svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">',
      '    <circle cx="20" cy="20" r="10" fill="#22c55e" />',
      "  </svg>",
      "  ```",
      "",
    ].join("\n");

    const board = parseBoard(source, { now: NOW });
    const task = board.tasks[0]!;
    expect(task.description).toBe(description);
    expect(task.comments[0]!.body).toBe(comment);

    const rendered = serializeBoard(board);
    expect(rendered).toContain(description);
    expect(rendered.match(/```svg/g)).toHaveLength(2);
    expect(rendered).toContain('    <circle cx="20" cy="20" r="10" fill="#22c55e" />');
    expect(parseBoard(rendered, { now: NOW })).toEqual(board);
  });

  test("creates and renders an empty board with all four columns", () => {
    const rendered = serializeBoard(createEmptyBoard("Empty"));
    expect(rendered).toBe(
      "# Empty\n\n## Awaiting Confirmation\n\n## To Do\n\n## In Progress\n\n## Awaiting Acceptance\n",
    );
    expect(parseBoard(rendered).tasks).toEqual([]);
  });

  test("reads a title without parsing the board", () => {
    expect(parseBoardTitle(SAMPLE)).toBe("Launch Plan");
    expect(parseBoardTitle("## To Do\n")).toBeNull();
  });
});

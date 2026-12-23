import type { TaskBoardService } from "../core/service.ts";
import {
  readNewTaskInput,
  readProjectReference,
  readTaskPatch,
} from "../core/inputs.ts";
import { BoardError, PRIORITIES } from "../core/types.ts";

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

type Args = Record<string, unknown>;

const PROJECT_SCHEMA = {
  type: "string",
  description:
    "Project id from list_projects, its name, or its registered folder path. Defaults to the server's project.",
};

const TASK_ID_SCHEMA = {
  type: "string",
  description:
    "Task id from the board, e.g. 202612230001; older boards use TASK-1.",
};

const CONFIRM_GATE_NOTE =
  "`confirm` is a gate for a human decision, never a done state: while a task waits there you can still read it with get_board, add comments with add_comment and edit its fields with update_task; it leaves confirm only through confirm_task with userConfirmed: true, which moves it back to todo — start_task then enters the work.";

function textArg(args: Args, key: string, label = key): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new BoardError("invalid", `${label} must be a non-empty string.`);
  }
  return value;
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new BoardError("invalid", `${label} must be a boolean.`);
  }
  return value;
}

function optionalText(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new BoardError("invalid", `${key} must be a string.`);
  }
  return value.trim() || undefined;
}

function rejectStatusArgument(tool: string, args: Args, hint: string): void {
  if (args.status === undefined) return;
  throw new BoardError("invalid", `${tool} does not take \`status\`: ${hint}`);
}

export function createTools(service: TaskBoardService): ToolDefinition[] {
  return [
    {
      name: "list_projects",
      title: "List projects",
      description:
        "List the registered task board projects (each has a TaskBoard.md).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: async () => ({
        projects: await service.listProjects(),
      }),
    },
    {
      name: "get_board",
      title: "Read a board",
      description:
        "Read one project's board with tasks grouped into Awaiting Confirmation (blocked on a human decision), To Do, and In Progress, including comments. Reading is always allowed, including for tasks in confirm.",
      inputSchema: {
        type: "object",
        properties: { project: PROJECT_SCHEMA },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: async (args) => service.getBoard(readProjectReference(args.project)),
    },
    {
      name: "create_project",
      title: "Register a project",
      description:
        "Register a folder as a project. Creates the folder and its TaskBoard.md when missing; registering an existing project is a no-op.",
      inputSchema: {
        type: "object",
        properties: {
          directory: {
            type: "string",
            description: "Absolute folder path that holds the project's TaskBoard.md.",
          },
          name: {
            type: "string",
            description:
              "Board title, used when TaskBoard.md has to be created (defaults to the folder name).",
          },
        },
        required: ["directory"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) =>
        service.addProject(
          textArg(args, "directory"),
          typeof args.name === "string" && args.name.trim()
            ? args.name
            : undefined,
        ),
    },
    {
      name: "create_task",
      title: "Create a task",
      description:
        "Add a task to a board. New tasks always land in To Do (`todo`); statuses are changed by start_task, request_confirmation, confirm_task and complete_task, never set directly.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          title: { type: "string", description: "Short task title." },
          description: {
            type: "string",
            description: "Optional Markdown description.",
          },
          priority: { type: "string", enum: [...PRIORITIES] },
        },
        required: ["title"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => {
        rejectStatusArgument(
          "create_task",
          args,
          "new tasks start in todo; use start_task or request_confirmation after creating it.",
        );
        return service.createTask(
          readProjectReference(args.project),
          readNewTaskInput(args),
        );
      },
    },
    {
      name: "update_task",
      title: "Update a task",
      description:
        "Edit a task's title, description or priority. Omitted fields stay unchanged. Status is not editable here: use start_task, request_confirmation, confirm_task or complete_task. Field edits are allowed while a task waits in confirm.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          title: { type: "string" },
          description: { type: "string" },
          priority: { type: "string", enum: [...PRIORITIES] },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => {
        rejectStatusArgument(
          "update_task",
          args,
          "statuses change only through start_task, request_confirmation, confirm_task and complete_task.",
        );
        return service.updateTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          readTaskPatch(args),
        );
      },
    },
    {
      name: "delete_task",
      title: "Delete a task",
      description:
        "Permanently remove a task and its comments from the board. Use it when the user asks to remove a task; delivered work is completed with complete_task instead (the board keeps no Done column).",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      handler: async (args) => {
        const task = await service.deleteTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
        );
        return { deleted: true, task };
      },
    },
    {
      name: "add_comment",
      title: "Add a comment",
      description:
        "Append a comment to a task. Allowed while a task waits in confirm (e.g. to record the user's answer or analysis).",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          body: { type: "string", description: "Comment text (Markdown)." },
        },
        required: ["taskId", "body"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) =>
        service.addComment(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          textArg(args, "body"),
        ),
    },
    {
      name: "start_task",
      title: "Start a task",
      description:
        "Enter work on a task: todo -> in-progress; calling it on an in-progress task returns it unchanged. A task in confirm is rejected: the user must confirm the pending question first — confirm_task moves the task back to todo, then start_task begins the work. " +
        CONFIRM_GATE_NOTE,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (args) => {
        if (args.userConfirmed !== undefined) {
          throw new BoardError(
            "invalid",
            "start_task no longer takes `userConfirmed`: a task in confirm must first be moved to todo with confirm_task(userConfirmed: true, comment?), then start_task.",
          );
        }
        return service.startTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
        );
      },
    },
    {
      name: "request_confirmation",
      title: "Request a user decision",
      description:
        "Ask the user to decide: todo/in-progress -> confirm (a task already in confirm stays there and gets the new question as a comment). `question` is required and is recorded as a comment on the task: state the concrete question or options the user must answer. Use it only when blocked on that decision, never for finished work. " +
        CONFIRM_GATE_NOTE,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          question: {
            type: "string",
            description:
              "The concrete question or decision the user must answer; recorded as a task comment.",
          },
        },
        required: ["taskId", "question"],
        additionalProperties: false,
      },
      annotations: {
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      handler: async (args) =>
        service.requestConfirmation(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          textArg(args, "question"),
        ),
    },
    {
      name: "confirm_task",
      title: "Confirm a task and move it to To Do",
      description:
        "Resolve a pending human decision: confirm -> todo. Set userConfirmed: true only after the user actually answered the pending question; the optional comment records their answer. start_task then enters the work.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          userConfirmed: {
            type: "boolean",
            description:
              "True only when the user confirmed the pending question; required.",
          },
          comment: {
            type: "string",
            description:
              "Optional confirmation answer or decision, recorded as a task comment.",
          },
        },
        required: ["taskId", "userConfirmed"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) =>
        service.confirmTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          {
            userConfirmed: optionalBoolean(args.userConfirmed, "userConfirmed"),
            comment: optionalText(args, "comment"),
          },
        ),
    },
    {
      name: "complete_task",
      title: "Complete a task",
      description:
        "Deliver a task: an in-progress task is DELETED from the board, because there is no Done column and completed work is not kept. Only works from in-progress: a todo task must be started first with start_task, and a task in confirm must wait for the user's decision — confirm_task moves it to todo, then start_task, then complete_task. The optional `summary` is echoed in the result only and is not stored.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          summary: {
            type: "string",
            description:
              "Optional completion summary, echoed back in the result only; never stored on the board.",
          },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      handler: async (args) => {
        const task = await service.completeTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
        );
        const summary = optionalText(args, "summary");
        return summary === undefined
          ? { deleted: true, task }
          : { deleted: true, task, summary };
      },
    },
  ];
}

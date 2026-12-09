import type { TaskBoardService } from "../core/service.ts";
import {
  readNewTaskInput,
  readProjectReference,
  readTaskPatch,
} from "../core/inputs.ts";
import {
  BoardError,
  PRIORITIES,
  TASK_STATUSES,
  type Task,
  type TaskStatus,
} from "../core/types.ts";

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

function textArg(args: Args, key: string, label = key): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new BoardError("invalid", `${label} must be a non-empty string.`);
  }
  return value;
}

function optionalPosition(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new BoardError("invalid", "position must be a number.");
  }
  return value;
}

const CONFIRM_QUESTION_SCHEMA = {
  type: "string",
  description:
    "Required when the status is `confirm`: the concrete question or decision the human must answer before work can continue. Never use confirm for finished work.",
};

function confirmQuestion(args: Args, status: unknown): string | null {
  if (status !== "confirm") return null;
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question) {
    throw new BoardError(
      "invalid",
      "`confirm` is a gate for a human decision, not a completed-work state: pass `question` with the concrete question the human must answer, or keep the task in todo/in-progress. Delivered work must be deleted with delete_task (there is no Done column).",
    );
  }
  return question;
}

async function withQuestionComment(
  service: TaskBoardService,
  project: string | undefined,
  task: Task,
  question: string | null,
): Promise<Task> {
  if (!question) return task;
  const comment = await service.addComment(project, task.id, question);
  return { ...task, comments: [...task.comments, comment] };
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
        "Read one project's board with tasks grouped into Awaiting Confirmation (blocked on a human decision), To Do, and In Progress, including comments.",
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
      description: "Add a task to a board. New tasks default to the To Do column. A task placed in `confirm` needs `question` (a human decision is pending).",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          title: { type: "string", description: "Short task title." },
          description: {
            type: "string",
            description: "Optional Markdown description.",
          },
          status: { type: "string", enum: [...TASK_STATUSES] },
          priority: { type: "string", enum: [...PRIORITIES] },
          question: CONFIRM_QUESTION_SCHEMA,
        },
        required: ["title"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => {
        const project = readProjectReference(args.project);
        const input = readNewTaskInput(args);
        const question = confirmQuestion(args, input.status);
        const task = await service.createTask(project, input);
        return withQuestionComment(service, project, task, question);
      },
    },
    {
      name: "update_task",
      title: "Update a task",
      description:
        "Edit a task's title, description, status, or priority. Omitted fields stay unchanged. Moving a task into `confirm` needs `question`.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string", description: "Task id, e.g. TASK-1." },
          title: { type: "string" },
          description: { type: "string" },
          status: { type: "string", enum: [...TASK_STATUSES] },
          priority: { type: "string", enum: [...PRIORITIES] },
          question: CONFIRM_QUESTION_SCHEMA,
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) => {
        const project = readProjectReference(args.project);
        const taskId = textArg(args, "taskId");
        const patch = readTaskPatch(args);
        const question = confirmQuestion(args, patch.status);
        const task = await service.updateTask(project, taskId, patch);
        return withQuestionComment(service, project, task, question);
      },
    },
    {
      name: "move_task",
      title: "Move a task",
      description:
        "Move a task to another column, optionally at a specific zero-based position. `confirm` is a blocking gate awaiting a human decision, not a completed-work state: moving there requires `question`, and leaving it needs the user's confirmation.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
          status: { type: "string", enum: [...TASK_STATUSES] },
          position: { type: "integer", minimum: 0 },
          question: CONFIRM_QUESTION_SCHEMA,
        },
        required: ["taskId", "status"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
      handler: async (args) => {
        const status = args.status;
        if (typeof status !== "string" || !(TASK_STATUSES as readonly string[]).includes(status)) {
          throw new BoardError("invalid", `Unknown status: ${String(status)}`);
        }
        const project = readProjectReference(args.project);
        const taskId = textArg(args, "taskId");
        const question = confirmQuestion(args, status);
        const task = await service.moveTask(
          project,
          taskId,
          status as TaskStatus,
          optionalPosition(args.position),
        );
        return withQuestionComment(service, project, task, question);
      },
    },
    {
      name: "delete_task",
      title: "Delete a task",
      description: "Permanently remove a task and its comments from the board. Use it for delivered work (the board keeps no Done column) or when the user asks to remove a task.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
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
      description: "Append a comment to a task.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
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
      name: "delete_comment",
      title: "Delete a comment",
      description: "Remove one comment from a task.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
          commentId: { type: "string" },
        },
        required: ["taskId", "commentId"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true, openWorldHint: false },
      handler: async (args) => {
        const comment = await service.deleteComment(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          textArg(args, "commentId"),
        );
        return { deleted: true, comment };
      },
    },
  ];
}

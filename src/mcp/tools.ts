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
    "Project id from list_projects, a directory, or a TaskBoard.md path. Defaults to the server's project (the workspace root).",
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

export function createTools(service: TaskBoardService): ToolDefinition[] {
  return [
    {
      name: "list_projects",
      title: "List projects",
      description:
        "List task board projects under the workspace root (each has a TaskBoard.md).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
      handler: async () => ({
        root: service.root,
        projects: await service.listProjects(),
      }),
    },
    {
      name: "get_board",
      title: "Read a board",
      description:
        "Read one project's board with tasks grouped into To Do, In Progress, and Done, including comments.",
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
      title: "Create a project",
      description:
        "Create a project folder with an empty TaskBoard.md under the workspace root.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Display name for the board." },
          directory: {
            type: "string",
            description:
              "Optional folder relative to the workspace root (defaults to a slug of the name).",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) =>
        service.createProject(
          textArg(args, "name"),
          typeof args.directory === "string" ? args.directory : undefined,
        ),
    },
    {
      name: "create_task",
      title: "Create a task",
      description: "Add a task to a board. New tasks default to the To Do column.",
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
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["title"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) =>
        service.createTask(
          readProjectReference(args.project),
          readNewTaskInput(args),
        ),
    },
    {
      name: "update_task",
      title: "Update a task",
      description:
        "Edit a task's title, description, status, priority, or tags. Omitted fields stay unchanged.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string", description: "Task id, e.g. t_1a2b3c4d5e." },
          title: { type: "string" },
          description: { type: "string" },
          status: { type: "string", enum: [...TASK_STATUSES] },
          priority: { type: "string", enum: [...PRIORITIES] },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: false, openWorldHint: false },
      handler: async (args) =>
        service.updateTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          readTaskPatch(args),
        ),
    },
    {
      name: "move_task",
      title: "Move a task",
      description:
        "Move a task to another column, optionally at a specific zero-based position.",
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: { type: "string" },
          status: { type: "string", enum: [...TASK_STATUSES] },
          position: { type: "integer", minimum: 0 },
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
        return service.moveTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          status as TaskStatus,
          optionalPosition(args.position),
        );
      },
    },
    {
      name: "delete_task",
      title: "Delete a task",
      description: "Permanently remove a task and its comments from the board.",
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

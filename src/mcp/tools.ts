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
  "`confirm` is a gate for a human decision, never a done state: get_board, add_comment and update_task still work there, and only confirm_task with userConfirmed: true moves it back to todo.";

const INTENT_TOOLS_NOTE =
  "Statuses change only through start_task, request_confirmation, confirm_task, submit_task, reject_task and complete_task.";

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

function requiredUserConfirmed(args: Args): true {
  const value = args.userConfirmed;
  if (value === undefined || value === null) {
    throw new BoardError(
      "invalid",
      "complete_task requires `userConfirmed`: set it to true only after the user explicitly accepts the delivered task; never assume acceptance.",
    );
  }
  if (typeof value !== "boolean") {
    throw new BoardError("invalid", "userConfirmed must be a boolean.");
  }
  if (!value) {
    throw new BoardError(
      "invalid",
      "complete_task requires `userConfirmed: true` from the user's acceptance; never complete a task on your own.",
    );
  }
  return true;
}

function requiredRejectComment(args: Args): string {
  const value = args.comment;
  if (typeof value !== "string" || !value.trim()) {
    throw new BoardError(
      "invalid",
      "reject_task requires `comment`: explain why the delivered work was rejected and what needs changing; it is recorded as a task comment.",
    );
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
        "Read one project's board grouped into Awaiting Confirmation, To Do, In Progress and Awaiting Acceptance (待验收), including comments. Reading is always allowed.",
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
        `Add a task to a board. New tasks always land in To Do (\`todo\`); ${INTENT_TOOLS_NOTE}`,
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
        `Edit a task's title, description or priority. Omitted fields stay unchanged. Status is not editable here. ${INTENT_TOOLS_NOTE} Field edits still work while a task waits in confirm or acceptance.`,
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
          INTENT_TOOLS_NOTE,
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
        `Delete a task and its comments, whatever its column. Managed screenshots are removed only when this was their last reference; screenshots still used elsewhere stay. Use only when the user explicitly asks to delete a task; this is distinct from complete_task, which deletes delivered work only after the user accepts it in acceptance. ${INTENT_TOOLS_NOTE}`,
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
        "Append a comment to a task. Allowed in any column, including confirm and acceptance.",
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
        "Enter work on a task: todo -> in-progress (no-op when already in-progress). Rejects tasks in confirm (confirm_task first) and acceptance (delivered work; if the user rejects it, call reject_task with the required comment, otherwise wait for acceptance). " +
        INTENT_TOOLS_NOTE +
        " " +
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
        `Ask the user to decide: todo/in-progress -> confirm (a task already in confirm gets the new question as a comment). \`question\` is required and recorded as a comment: state the concrete question or options the user must answer. Use it only when blocked on a decision, never for finished work (use submit_task); rejects tasks in acceptance (use reject_task if the user rejects the delivered work). ${INTENT_TOOLS_NOTE}`,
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
        `Resolve a pending human decision: confirm -> todo. Set userConfirmed: true only after the user actually answered the pending question; the optional comment records their answer. start_task then enters work; submit_task delivers finished work. Rejected for tasks not in confirm (including acceptance). ${INTENT_TOOLS_NOTE}`,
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
      name: "submit_task",
      title: "Submit delivered work",
      description:
        `Deliver finished work for acceptance: in-progress -> acceptance (待验收, Awaiting Acceptance); the task, its comments and screenshots are kept on the board. Calling it again in acceptance changes nothing. The optional \`summary\` is echoed in the result only and is never stored. Rejects todo (start it first) and confirm (confirm_task first). ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          summary: {
            type: "string",
            description:
              "Optional delivery summary, echoed back in the result only; never stored on the board.",
          },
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
        const task = await service.submitTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
        );
        const summary = optionalText(args, "summary");
        return summary === undefined
          ? { deleted: false, task }
          : { deleted: false, task, summary };
      },
    },
    {
      name: "reject_task",
      title: "Reject delivered work",
      description:
        `Send delivered work back for fixes: acceptance (待验收) -> in-progress (进行中). \`comment\` is required and recorded as a task comment in the same write: explain why the delivered work was rejected and what needs changing. Use it when the user rejects the delivered work or asks to send it back; the task, its earlier comments and screenshots stay on the board. Rejects todo, confirm and in-progress tasks; after the fixes call submit_task again. ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          comment: {
            type: "string",
            description:
              "Required rejection comment: why the delivered work was rejected and what needs changing; recorded as a task comment.",
          },
        },
        required: ["taskId", "comment"],
        additionalProperties: false,
      },
      annotations: {
        destructiveHint: false,
        openWorldHint: false,
      },
      handler: async (args) =>
        service.rejectTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          requiredRejectComment(args),
        ),
    },
    {
      name: "complete_task",
      title: "Complete an accepted task",
      description:
        `Finish a task the user has accepted in acceptance (待验收): deletes the task and its comments from the board and returns the removed task with \`deleted: true\`. Requires \`userConfirmed: true\` only after the user explicitly accepts the delivered work; never assume acceptance. If the user rejects the delivered work, call reject_task with the required comment instead. Rejects todo, confirm and in-progress, and rejects missing or false confirmation. Managed screenshots are removed only when this was their last reference. Use submit_task to deliver work for acceptance; delete_task is only when the user explicitly asks to delete a task. ${INTENT_TOOLS_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          project: PROJECT_SCHEMA,
          taskId: TASK_ID_SCHEMA,
          userConfirmed: {
            type: "boolean",
            description:
              "True only after the user explicitly accepts the delivered task in acceptance; required. Never set it on your own.",
          },
        },
        required: ["taskId", "userConfirmed"],
        additionalProperties: false,
      },
      annotations: {
        destructiveHint: true,
        openWorldHint: false,
      },
      handler: async (args) => {
        const task = await service.completeTask(
          readProjectReference(args.project),
          textArg(args, "taskId"),
          { userConfirmed: requiredUserConfirmed(args) },
        );
        return { deleted: true, task };
      },
    },
  ];
}

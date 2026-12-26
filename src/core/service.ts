import { stat } from "node:fs/promises";
import {
  saveClipboardAssets,
  type ClipboardAssetInput,
  type ClipboardAssetSurface,
  type SavedClipboardAsset,
} from "./assets.ts";
import { readProjectImageFile, type ProjectImage } from "./images.ts";
import { BoardStore } from "./store.ts";
import {
  ProjectRegistry,
  projectInfoFromBoard,
  type ProjectSeed,
  type RegisteredProject,
} from "./projects.ts";
import {
  BoardError,
  groupColumns,
  TASK_STATUSES,
  type AllTasksBoardView,
  type Board,
  type BoardView,
  type Comment,
  type NewTaskInput,
  type ProjectInfo,
  type Task,
  type TaskPatch,
  type TaskStatus,
  type TaskWithProject,
} from "./types.ts";
import {
  planTransition,
  type WorkflowAction,
  type WorkflowContext,
} from "./workflow.ts";

export interface TaskBoardServiceOptions {
  /** JSON registry of project folders. */
  projectsFile?: string;
  /** Explicit projects, e.g. a single folder for a CLI session. */
  projects?: ProjectSeed[];
  /** Project id, name, or folder used when a call omits `project`. */
  defaultProject?: string;
  now?: () => string;
  /** Shared task-numbering state; defaults to the user's config file. */
  numberingFile?: string;
}

export interface ResolvedProject {
  id: string;
  directory: string;
  store: BoardStore;
  exists: boolean;
}

export interface ConfirmTaskOptions {
  /** True only when the user confirmed the pending question. */
  userConfirmed?: boolean;
  /** The user's confirmation answer or decision, recorded as a comment. */
  comment?: string;
}

export interface CompleteTaskOptions {
  /** True only when the user accepted the delivered work. */
  userConfirmed?: boolean;
}

/**
 * Shared application layer used by the MCP server and the local web UI.
 * Both surfaces read and write the same Markdown documents.
 */
export class TaskBoardService {
  readonly projects: ProjectRegistry;
  readonly #defaultProject: string | undefined;
  readonly #now: (() => string) | undefined;
  readonly #numberingFile: string | undefined;

  constructor(options: TaskBoardServiceOptions = {}) {
    this.projects = new ProjectRegistry({
      file: options.projectsFile,
      projects: options.projects,
    });
    this.#defaultProject = options.defaultProject;
    this.#now = options.now;
    this.#numberingFile = options.numberingFile;
  }

  listProjects(): Promise<ProjectInfo[]> {
    return this.projects.list();
  }

  /** Registers a project folder, creating its TaskBoard.md when missing. */
  addProject(directory: string, name?: string): Promise<ProjectInfo> {
    return this.projects.add(directory, name);
  }

  /**
   * Drops the retired Done section from every registered board. Boards
   * without that legacy heading are left untouched.
   */
  async migrateLegacyBoards(): Promise<number> {
    let migrated = 0;
    for (const project of await this.projects.list()) {
      if (await this.#store(project.directory).migrateLegacyStatuses()) migrated += 1;
    }
    return migrated;
  }

  /** Unregisters a project without deleting its TaskBoard.md. */
  async removeProject(reference: string): Promise<void> {
    await this.projects.remove(reference);
  }

  async resolve(project?: string): Promise<ResolvedProject> {
    const reference = project?.trim();
    const entry = reference
      ? await this.projects.resolve(reference)
      : await this.#defaultEntry();
    const store = this.#store(entry.directory);
    return {
      id: entry.id,
      directory: entry.directory,
      store,
      exists: await store.exists(),
    };
  }

  async getBoard(project?: string): Promise<BoardView> {
    const resolved = await this.resolve(project);
    const { board, exists } = await resolved.store.readState();
    return {
      project: await this.#projectInfo(resolved, board),
      title: board.title,
      boardPath: resolved.store.filePath,
      exists,
      columns: groupColumns(board.tasks),
    };
  }

  /**
   * Reads an image below the registered project folder. The HTTP layer only
   * exposes this behind the board's existing token/session guard.
   */
  async readProjectImage(
    project: string | undefined,
    path: string,
  ): Promise<ProjectImage> {
    const resolved = await this.resolve(project);
    return readProjectImageFile(resolved.directory, path);
  }

  /**
   * Validates and stores pasted screenshots in the resolved project. The
   * caller has already authenticated the request; the multipart channel is
   * separate from the JSON board payload.
   */
  async saveClipboardAssets(
    project: string | undefined,
    surface: ClipboardAssetSurface,
    files: readonly ClipboardAssetInput[],
  ): Promise<SavedClipboardAsset[]> {
    const resolved = await this.resolve(project);
    return saveClipboardAssets(resolved.directory, files, {
      surface,
      now: this.#now,
    });
  }

  async getAllTasksBoard(): Promise<AllTasksBoardView> {
    const projects = await this.listProjects();
    const columns = TASK_STATUSES.map((status) => ({
      status,
      tasks: [] as TaskWithProject[],
    }));
    let exists = false;
    for (const project of projects) {
      const view = await this.getBoard(project.id);
      if (!view.exists) continue;
      exists = true;
      for (const column of view.columns) {
        const target = columns.find((item) => item.status === column.status);
        if (!target) continue;
        for (const task of column.tasks) {
          target.tasks.push({
            ...task,
            projectId: project.id,
            projectName: project.name,
          });
        }
      }
    }
    return { title: "所有任务", exists, columns };
  }

  async createTask(project: string | undefined, input: NewTaskInput): Promise<Task> {
    const resolved = await this.resolve(project);
    return resolved.store.createTask(input);
  }

  async updateTask(
    project: string | undefined,
    taskId: string,
    patch: TaskPatch,
  ): Promise<Task> {
    const store = await this.#existingStore(project);
    return store.updateTask(taskId, patch);
  }

  async moveTask(
    project: string | undefined,
    taskId: string,
    status: TaskStatus,
    position?: number,
  ): Promise<Task> {
    const store = await this.#existingStore(project);
    return store.moveTask(taskId, status, position);
  }

  async deleteTask(project: string | undefined, taskId: string): Promise<Task> {
    return (await this.#existingStore(project)).deleteTask(taskId);
  }

  /**
   * Enters work on a task: todo -> in-progress; in-progress is a no-op.
   * Tasks in confirm are rejected; tasks in acceptance must be rejected with
   * rejectTask when the user rejects the delivered work.
   */
  async startTask(project: string | undefined, taskId: string): Promise<Task> {
    return this.#applyWorkflow(project, taskId, "start");
  }

  /**
   * Parks a task on a human decision: todo/in-progress -> confirm, recording
   * the required question as a comment. A task already in confirm stays there;
   * a task in acceptance is rejected.
   */
  async requestConfirmation(
    project: string | undefined,
    taskId: string,
    question: string,
  ): Promise<Task> {
    return this.#applyWorkflow(project, taskId, "request_confirmation", {
      question,
    });
  }

  /**
   * Resolves a human decision: confirm -> todo, only with the user's
   * confirmation; the optional comment records their answer.
   */
  async confirmTask(
    project: string | undefined,
    taskId: string,
    options: ConfirmTaskOptions = {},
  ): Promise<Task> {
    return this.#applyWorkflow(project, taskId, "confirm", {
      userConfirmed: options.userConfirmed,
      comment: options.comment,
    });
  }

  /**
   * Submits delivered work for acceptance: in-progress -> acceptance.
   * Repeating it on an acceptance task is a no-op; todo and confirm are
   * rejected with the next step to call.
   */
  async submitTask(project: string | undefined, taskId: string): Promise<Task> {
    return this.#applyWorkflow(project, taskId, "submit");
  }

  /**
   * Rejects delivered work and sends it back: acceptance -> in-progress. The
   * required comment records why it was rejected and what needs changing, in
   * the same write as the move. Other statuses are rejected.
   */
  async rejectTask(
    project: string | undefined,
    taskId: string,
    comment: string,
  ): Promise<Task> {
    return this.#applyWorkflow(project, taskId, "reject", { comment });
  }

  /**
   * Completes a task after user acceptance: acceptance -> deleted, returning
   * the deleted task, only with `userConfirmed: true`. Acceptance without
   * confirmation, in-progress, todo and confirm are rejected; use rejectTask
   * when the user rejects the delivered work instead.
   */
  async completeTask(
    project: string | undefined,
    taskId: string,
    options: CompleteTaskOptions = {},
  ): Promise<Task> {
    return this.#applyWorkflow(project, taskId, "complete", {
      userConfirmed: options.userConfirmed,
    });
  }

  async addComment(
    project: string | undefined,
    taskId: string,
    body: string,
  ): Promise<Comment> {
    return (await this.#existingStore(project)).addComment(taskId, body);
  }

  async deleteComment(
    project: string | undefined,
    taskId: string,
    commentId: string,
  ): Promise<Comment> {
    return (await this.#existingStore(project)).deleteComment(taskId, commentId);
  }

  async #applyWorkflow(
    project: string | undefined,
    taskId: string,
    action: WorkflowAction,
    context: WorkflowContext = {},
  ): Promise<Task> {
    const store = await this.#existingStore(project);
    return store.applyTransition(taskId, (status) =>
      planTransition(status, action, context),
    );
  }

  #store(directory: string): BoardStore {
    return new BoardStore(directory, {
      now: this.#now,
      numberingFile: this.#numberingFile,
    });
  }

  async #defaultEntry(): Promise<RegisteredProject> {
    const configured = this.#defaultProject?.trim();
    if (configured) return this.projects.resolve(configured);
    return this.projects.defaultEntry();
  }

  async #projectInfo(
    resolved: ResolvedProject,
    board: Board,
  ): Promise<ProjectInfo> {
    let updatedAt: string | null = null;
    try {
      updatedAt = (await stat(resolved.store.filePath)).mtime.toISOString();
    } catch {
      updatedAt = null;
    }
    return projectInfoFromBoard(
      resolved.id,
      resolved.directory,
      resolved.store.filePath,
      board,
      resolved.exists,
      updatedAt,
    );
  }

  async #existingStore(project?: string): Promise<BoardStore> {
    const resolved = await this.resolve(project);
    if (!resolved.exists) {
      throw new BoardError(
        "not_found",
        `No TaskBoard.md for project "${resolved.id}".`,
      );
    }
    return resolved.store;
  }
}

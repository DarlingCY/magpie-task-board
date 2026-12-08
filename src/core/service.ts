import { BoardStore } from "./store.ts";
import { TaskBoardWorkspace } from "./projects.ts";
import {
  BoardError,
  groupColumns,
  TASK_STATUSES,
  type AllTasksBoardView,
  type BoardView,
  type Comment,
  type NewTaskInput,
  type ProjectInfo,
  type Task,
  type TaskPatch,
  type TaskStatus,
  type TaskWithProject,
} from "./types.ts";

export interface TaskBoardServiceOptions {
  root: string;
  /** Project id used when a tool call omits `project`. Defaults to `.` (the root board). */
  defaultProject?: string;
  now?: () => string;
}

export interface ResolvedProject {
  id: string;
  directory: string;
  store: BoardStore;
  exists: boolean;
}

/**
 * Shared application layer used by the MCP server and the local web UI.
 * Both surfaces read and write the same Markdown documents.
 */
export class TaskBoardService {
  readonly workspace: TaskBoardWorkspace;
  readonly #defaultProject: string | undefined;
  readonly #now: (() => string) | undefined;

  constructor(options: TaskBoardServiceOptions | string) {
    const normalized: TaskBoardServiceOptions =
      typeof options === "string" ? { root: options } : options;
    this.workspace = new TaskBoardWorkspace(normalized.root);
    this.#defaultProject = normalized.defaultProject;
    this.#now = normalized.now;
  }

  get root(): string {
    return this.workspace.root;
  }

  listProjects(): Promise<ProjectInfo[]> {
    return this.workspace.listProjects();
  }

  async resolve(project?: string): Promise<ResolvedProject> {
    const reference = project?.trim() || this.#defaultProject?.trim() || ".";
    const { id, directory } = this.workspace.resolveReference(reference);
    const store = new BoardStore(directory, this.#now ? { now: this.#now } : {});
    return { id, directory, store, exists: await store.exists() };
  }

  async getBoard(project?: string): Promise<BoardView> {
    const resolved = await this.resolve(project);
    const { board, exists } = await resolved.store.readState();
    if (!exists && resolved.id !== ".") {
      throw new BoardError(
        "not_found",
        `No TaskBoard.md for project "${resolved.id}".`,
      );
    }
    const info = await this.workspace.projectInfo(resolved.id, board);
    return {
      project: info,
      title: board.title,
      boardPath: resolved.store.filePath,
      exists,
      columns: groupColumns(board.tasks),
    };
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

  createProject(name: string, directory?: string): Promise<ProjectInfo> {
    return this.workspace.createProject(name, directory);
  }

  async createTask(project: string | undefined, input: NewTaskInput): Promise<Task> {
    const resolved = await this.resolve(project);
    if (!resolved.exists && resolved.id !== ".") {
      throw new BoardError(
        "not_found",
        `No TaskBoard.md for project "${resolved.id}". Create the project first.`,
      );
    }
    return resolved.store.createTask(input);
  }

  async updateTask(
    project: string | undefined,
    taskId: string,
    patch: TaskPatch,
  ): Promise<Task> {
    return (await this.#existingStore(project)).updateTask(taskId, patch);
  }

  async moveTask(
    project: string | undefined,
    taskId: string,
    status: TaskStatus,
    position?: number,
  ): Promise<Task> {
    return (await this.#existingStore(project)).moveTask(taskId, status, position);
  }

  async deleteTask(project: string | undefined, taskId: string): Promise<Task> {
    return (await this.#existingStore(project)).deleteTask(taskId);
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

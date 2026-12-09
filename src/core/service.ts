import { stat } from "node:fs/promises";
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

export interface TaskBoardServiceOptions {
  /** JSON registry of project folders. */
  projectsFile?: string;
  /** Explicit projects, e.g. a single folder for a CLI session. */
  projects?: ProjectSeed[];
  /** Project id, name, or folder used when a call omits `project`. */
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
  readonly projects: ProjectRegistry;
  readonly #defaultProject: string | undefined;
  readonly #now: (() => string) | undefined;

  constructor(options: TaskBoardServiceOptions = {}) {
    this.projects = new ProjectRegistry({
      file: options.projectsFile,
      projects: options.projects,
    });
    this.#defaultProject = options.defaultProject;
    this.#now = options.now;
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
      const store = new BoardStore(
        project.directory,
        this.#now ? { now: this.#now } : {},
      );
      if (await store.migrateLegacyStatuses()) migrated += 1;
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
    const store = new BoardStore(entry.directory, this.#now ? { now: this.#now } : {});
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

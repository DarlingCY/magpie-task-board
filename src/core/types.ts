export const TASK_STATUSES = [
  "confirm",
  "todo",
  "in-progress",
  "acceptance",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const STATUS_LABELS: Record<TaskStatus, string> = {
  confirm: "Awaiting Confirmation",
  todo: "To Do",
  "in-progress": "In Progress",
  acceptance: "Awaiting Acceptance",
};

export const PRIORITIES = ["none", "low", "medium", "high"] as const;

export type TaskPriority = (typeof PRIORITIES)[number];

export interface Comment {
  id: string;
  createdAt: string;
  body: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  createdAt: string;
  updatedAt: string;
  comments: Comment[];
  /** Additional `- key: value` metadata lines preserved from hand edits. */
  extra: Record<string, string>;
}

export interface Board {
  title: string;
  /** Free-form Markdown between the `#` title and the first status column. */
  intro: string;
  tasks: Task[];
}

export interface Column {
  status: TaskStatus;
  label: string;
  tasks: Task[];
}

export interface BoardView {
  project: ProjectInfo;
  title: string;
  boardPath: string;
  exists: boolean;
  columns: Column[];
}

export interface TaskWithProject extends Task {
  projectId: string;
  projectName: string;
}

export interface AllTasksBoardView {
  title: string;
  exists: boolean;
  columns: Array<{ status: TaskStatus; tasks: TaskWithProject[] }>;
}

export interface ProjectCounts {
  confirm: number;
  todo: number;
  "in-progress": number;
  acceptance: number;
  total: number;
}

export interface ProjectInfo {
  /** Unique slug assigned when the folder was registered. */
  id: string;
  name: string;
  directory: string;
  boardPath: string;
  updatedAt: string | null;
  counts: ProjectCounts;
}

export interface NewTaskInput {
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
}

export interface TaskPatch {
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
}

export type BoardErrorCode =
  | "not_found"
  | "already_exists"
  | "invalid"
  | "locked"
  | "exhausted"
  | "io";

export class BoardError extends Error {
  readonly code: BoardErrorCode;

  constructor(code: BoardErrorCode, message: string) {
    super(message);
    this.name = "BoardError";
    this.code = code;
  }
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return (
    typeof value === "string" &&
    (TASK_STATUSES as readonly string[]).includes(value)
  );
}

export function isTaskPriority(value: unknown): value is TaskPriority {
  return (
    typeof value === "string" && (PRIORITIES as readonly string[]).includes(value)
  );
}

export function emptyCounts(): ProjectCounts {
  return { confirm: 0, todo: 0, "in-progress": 0, acceptance: 0, total: 0 };
}

export function countTasks(tasks: Task[]): ProjectCounts {
  const counts = emptyCounts();
  for (const task of tasks) {
    counts[task.status] += 1;
    counts.total += 1;
  }
  return counts;
}

export function groupColumns(tasks: Task[]): Column[] {
  return TASK_STATUSES.map((status) => ({
    status,
    label: STATUS_LABELS[status],
    tasks: tasks.filter((task) => task.status === status),
  }));
}

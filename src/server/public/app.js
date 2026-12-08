const STORAGE_KEY = "magpie-task-board.project";
const STATUS_LABELS = {
  todo: "To Do",
  "in-progress": "In Progress",
  done: "Done",
};

const state = {
  root: "",
  projects: [],
  selected: ".",
  board: null,
  editingTaskId: null,
  dragId: null,
  suppressClickUntil: 0,
};

const $ = (selector) => document.querySelector(selector);
const projectQuery = (id) => `?project=${encodeURIComponent(id ?? ".")}`;

function storedProject() {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function rememberProject(id) {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Sandboxed frames (Magpie's page) have no storage of their own.
  }
}

const TOKEN =
  document.querySelector('meta[name="taskboard-token"]')?.content ?? "";

const toastState = { timer: null };

async function api(path, { method = "GET", body } = {}) {
  const options = { method, headers: {} };
  if (TOKEN) options.headers["x-taskboard-token"] = TOKEN;
  if (body !== undefined) {
    options.headers["content-type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!response.ok) {
    throw new Error(data?.error || `Request failed (${response.status})`);
  }
  return data;
}

function showToast(message, isError = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.hidden = false;
  clearTimeout(toastState.timer);
  toastState.timer = setTimeout(() => {
    toast.hidden = true;
  }, 3200);
}

function setStatus(text) {
  $("#status-line").textContent = text;
}

function basename(path) {
  const parts = String(path).split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? "";
}

function splitTags(value) {
  return value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function formatDate(iso, withTime = false) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return withTime
    ? date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function relativeBoardPath(project) {
  return project.id === "." ? "TaskBoard.md" : `${project.id}/TaskBoard.md`;
}

async function refreshProjects() {
  const data = await api("/api/projects");
  state.root = data.root ?? "";
  state.projects = data.projects;
  $("#new-project").disabled = !state.root;
  renderWorkspaceName();
  renderProjectOptions();
}

function renderWorkspaceName() {
  const name = basename(state.root) || "No workspace";
  const label = $("#workspace-name");
  label.textContent = name;
  label.title = state.root || "";
  $("#crumb-workspace").textContent = name;
}

function renderProjectOptions() {
  const list = $("#project-list");
  list.replaceChildren();
  if (!state.root) {
    const empty = document.createElement("p");
    empty.className = "project-empty";
    empty.textContent = "Choose a workspace folder";
    list.append(empty);
    return;
  }
  if (state.projects.length === 0) {
    const empty = document.createElement("p");
    empty.className = "project-empty";
    empty.textContent = "No boards yet";
    list.append(empty);
    return;
  }
  for (const project of state.projects) list.append(createProjectRow(project));
  syncProjectSelection();
}

function createProjectRow(project) {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "project";
  row.dataset.projectId = project.id;
  row.setAttribute("aria-label", `Open ${project.name}`);

  const name = document.createElement("span");
  name.className = "project-name";
  name.textContent = project.name;
  row.append(name);

  if (project.counts.total > 0) {
    const count = document.createElement("span");
    count.className = "project-count";
    count.textContent = String(project.counts.total);
    row.append(count);
  }

  row.addEventListener("click", () => {
    selectProject(project.id).catch((error) => showToast(error.message, true));
  });
  return row;
}

function syncProjectSelection() {
  for (const row of document.querySelectorAll(".project")) {
    const active = row.dataset.projectId === state.selected;
    row.classList.toggle("active", active);
    if (active) row.setAttribute("aria-current", "page");
    else row.removeAttribute("aria-current");
  }
}

async function selectProject(id, { persist = true } = {}) {
  state.selected = id || ".";
  if (persist) rememberProject(state.selected);
  syncProjectSelection();
  await loadBoard();
}

async function loadBoard() {
  setStatus("Loading…");
  const view = await api(`/api/board${projectQuery(state.selected)}`);
  state.board = view;
  state.selected = view.project.id;
  ensureProjectOption(view.project);
  syncProjectSelection();
  renderHeader();
  renderBoard();
}

function ensureProjectOption(project) {
  if (state.projects.length === 0) return;
  const selector = `.project[data-project-id="${CSS.escape(project.id)}"]`;
  if (!document.querySelector(selector)) {
    $("#project-list").append(createProjectRow(project));
  }
  syncProjectSelection();
}

function renderHeader() {
  const board = state.board;
  if (!board) return;
  const path = relativeBoardPath(board.project);
  $("#board-path").textContent = path;
  $("#board-path").title = board.boardPath;
  $("#board-file").textContent = path;
  $("#crumb-project").textContent = board.exists ? board.project.name : "New board";
  $("#new-task").disabled = !board.exists;
  $("#empty-board").hidden = board.exists;
  $("#board").hidden = !board.exists;

  const counts = board.project.counts;
  $("#board-count").textContent = counts.total
    ? `${counts.total} task${counts.total === 1 ? "" : "s"}`
    : "No tasks";

  if (!board.exists) {
    setStatus("No board yet");
    return;
  }

  const updated = board.project.updatedAt
    ? ` · updated ${formatDate(board.project.updatedAt)}`
    : "";
  setStatus(
    `${counts.todo} to do · ${counts["in-progress"]} in progress · ${counts.done} done${updated}`,
  );
}

function renderBoard() {
  renderTaskIndex();
  const container = $("#board");
  const board = state.board;
  if (!board || !board.exists) {
    container.replaceChildren();
    return;
  }
  container.replaceChildren(...board.columns.map(renderColumn));
}

function renderTaskIndex() {
  const list = $("#task-index");
  const count = $("#task-index-count");
  list.replaceChildren();

  const columns = state.board?.columns ?? [];
  const rows = columns.flatMap((column) =>
    column.tasks.map((task) => ({ task, status: column.status })),
  );
  count.textContent = String(rows.length);

  if (rows.length === 0) {
    const empty = document.createElement("p");
    empty.className = "task-empty";
    empty.textContent = state.board?.exists ? "No tasks yet" : "No board yet";
    list.append(empty);
    return;
  }

  for (const { task, status } of rows) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "task-row";
    row.dataset.taskId = task.id;
    row.title = task.title;

    const dot = document.createElement("span");
    dot.className = "task-dot";
    dot.dataset.status = status;
    dot.setAttribute("aria-hidden", "true");

    const title = document.createElement("span");
    title.className = "task-title";
    title.textContent = task.title;
    row.append(dot, title);

    if (task.priority !== "none") {
      const priority = document.createElement("span");
      priority.className = "task-prio";
      priority.dataset.priority = task.priority;
      priority.title = `Priority: ${task.priority}`;
      row.append(priority);
    }

    row.addEventListener("click", () => {
      const current = findTask(task.id);
      if (current) openTaskDialog(current);
    });
    list.append(row);
  }
}

function renderColumn(column) {
  const section = document.createElement("section");
  section.className = "column";
  section.dataset.status = column.status;

  const header = document.createElement("header");
  header.className = "column-header";
  const dot = document.createElement("span");
  dot.className = "column-dot";
  dot.setAttribute("aria-hidden", "true");
  const title = document.createElement("h2");
  title.className = "column-title";
  title.textContent = STATUS_LABELS[column.status] ?? column.status;
  const count = document.createElement("span");
  count.className = "count";
  count.textContent = String(column.tasks.length);
  const add = document.createElement("button");
  add.type = "button";
  add.className = "icon-btn column-add";
  add.dataset.addStatus = column.status;
  add.title = `Add to ${title.textContent}`;
  add.setAttribute("aria-label", `Add a task to ${title.textContent}`);
  add.textContent = "+";
  header.append(dot, title, count, add);

  const cards = document.createElement("div");
  cards.className = "cards";
  if (column.tasks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "column-empty";
    empty.textContent = "Drop tasks here";
    cards.append(empty);
  } else {
    for (const task of column.tasks) cards.append(renderCard(task));
  }

  section.addEventListener("dragover", (event) => {
    if (!state.dragId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    section.classList.add("drop-target");
  });
  section.addEventListener("dragleave", (event) => {
    if (!section.contains(event.relatedTarget)) {
      section.classList.remove("drop-target");
    }
  });
  section.addEventListener("drop", async (event) => {
    event.preventDefault();
    section.classList.remove("drop-target");
    const taskId =
      event.dataTransfer.getData("text/plain") || state.dragId;
    if (!taskId) return;
    const position = dropIndex(cards, event.clientY);
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/move${projectQuery(state.selected)}`, {
        method: "POST",
        body: { status: column.status, position },
      });
      await refreshAfterMutation();
      showToast(`Moved to ${STATUS_LABELS[column.status] ?? column.status}`);
    } catch (error) {
      showToast(error.message, true);
    }
  });

  section.append(header, cards);
  return section;
}

function dropIndex(container, clientY) {
  const cards = [...container.querySelectorAll(".card:not(.dragging)")];
  for (let index = 0; index < cards.length; index += 1) {
    const rect = cards[index].getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) return index;
  }
  return cards.length;
}

function renderCard(task) {
  const fragment = $("#card-template").content.cloneNode(true);
  const card = fragment.querySelector(".card");
  card.dataset.taskId = task.id;
  const taskId = card.querySelector(".task-id");
  taskId.textContent = task.id;
  taskId.title = task.id;
  card.dataset.priority = task.priority;
  card.setAttribute("aria-label", `${task.title} — open task`);

  const priority = card.querySelector(".priority-chip");
  if (task.priority !== "none") {
    priority.hidden = false;
    priority.dataset.priority = task.priority;
    priority.textContent = task.priority;
  }

  const comments = card.querySelector(".comment-count");
  if (task.comments.length > 0) {
    comments.hidden = false;
    comments.textContent = `${task.comments.length} comment${task.comments.length === 1 ? "" : "s"}`;
  }

  card.querySelector(".card-title").textContent = task.title;

  const description = card.querySelector(".card-description");
  const preview = task.description.replace(/\s+/g, " ").trim();
  if (preview) {
    description.hidden = false;
    description.textContent =
      preview.length > 160 ? `${preview.slice(0, 157)}…` : preview;
  }

  const tags = card.querySelector(".tags");
  for (const tag of task.tags) {
    const chip = document.createElement("span");
    chip.className = "tag";
    chip.textContent = tag;
    tags.append(chip);
  }

  const updated = card.querySelector(".card-updated");
  updated.textContent = formatDate(task.updatedAt);
  updated.title = `Updated ${task.updatedAt}`;

  card.addEventListener("click", () => {
    if (Date.now() < state.suppressClickUntil) return;
    openTaskDialog(task);
  });
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openTaskDialog(task);
    }
  });
  card.addEventListener("dragstart", (event) => {
    state.dragId = task.id;
    state.suppressClickUntil = Date.now() + 200;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", task.id);
    requestAnimationFrame(() => card.classList.add("dragging"));
  });
  card.addEventListener("dragend", () => {
    state.dragId = null;
    state.suppressClickUntil = Date.now() + 200;
    card.classList.remove("dragging");
    document
      .querySelectorAll(".column.drop-target")
      .forEach((column) => column.classList.remove("drop-target"));
  });

  return fragment;
}

function findTask(taskId) {
  if (!state.board?.columns) return null;
  for (const column of state.board.columns) {
    const task = column.tasks.find((item) => item.id === taskId);
    if (task) return task;
  }
  return null;
}

function openTaskDialog(task, defaultStatus = "todo") {
  state.editingTaskId = task?.id ?? null;
  $("#task-dialog-title").textContent = task ? "Edit task" : "New task";
  $("#task-title").value = task?.title ?? "";
  $("#task-status").value = task?.status ?? defaultStatus;
  $("#task-priority").value = task?.priority ?? "none";
  $("#task-tags").value = task ? task.tags.join(", ") : "";
  $("#task-description").value = task?.description ?? "";
  $("#task-error").hidden = true;
  $("#delete-task").hidden = !task;
  $("#comments-section").hidden = !task;
  $("#comment-body").value = "";
  $("#comment-list").replaceChildren();
  if (task) renderComments(task);

  const dialog = $("#task-dialog");
  if (!dialog.open) dialog.showModal();
  $("#task-title").focus();
  $("#task-title").select();
}

function renderComments(task) {
  const list = $("#comment-list");
  list.replaceChildren();
  $("#comment-total").textContent = String(task.comments.length);

  if (task.comments.length === 0) {
    const empty = document.createElement("li");
    empty.className = "comment-empty";
    empty.textContent = "No comments yet.";
    list.append(empty);
    return;
  }

  for (const comment of task.comments) {
    const item = document.createElement("li");
    item.className = "comment-item";

    const content = document.createElement("div");
    content.className = "comment-content";
    const body = document.createElement("p");
    body.className = "comment-body";
    body.textContent = comment.body;
    const time = document.createElement("time");
    time.className = "comment-time";
    time.dateTime = comment.createdAt;
    time.textContent = formatDate(comment.createdAt, true);
    content.append(body, time);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "comment-delete";
    remove.dataset.commentId = comment.id;
    remove.setAttribute("aria-label", "Delete comment");
    remove.textContent = "×";

    item.append(content, remove);
    list.append(item);
  }
}

async function refreshBoardInPlace() {
  const view = await api(`/api/board${projectQuery(state.selected)}`);
  state.board = view;
  renderHeader();
  renderBoard();
}

async function refreshBoard() {
  await refreshProjects();
  await loadBoard();
}

async function refreshAfterMutation() {
  await refreshProjects();
  await loadBoard();
}

function currentTaskPayload() {
  const tags = splitTags($("#task-tags").value);
  return {
    title: $("#task-title").value.trim(),
    description: $("#task-description").value,
    status: $("#task-status").value,
    priority: $("#task-priority").value,
    tags,
  };
}

async function saveTask(event) {
  event.preventDefault();
  const submit = $("#task-form button[type='submit']");
  const payload = currentTaskPayload();
  if (!payload.title) {
    $("#task-title").focus();
    return;
  }

  submit.disabled = true;
  $("#task-error").hidden = true;
  try {
    const editingId = state.editingTaskId;
    if (editingId) {
      await api(
        `/api/tasks/${encodeURIComponent(editingId)}${projectQuery(state.selected)}`,
        { method: "PATCH", body: payload },
      );
    } else {
      await api(`/api/tasks${projectQuery(state.selected)}`, {
        method: "POST",
        body: payload,
      });
    }
    $("#task-dialog").close();
    showToast(editingId ? "Task saved" : "Task created");
    await refreshAfterMutation();
  } catch (error) {
    const box = $("#task-error");
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

async function deleteCurrentTask() {
  if (!state.editingTaskId) return;
  if (!confirm("Delete this task and its comments?")) return;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(state.editingTaskId)}${projectQuery(state.selected)}`,
      { method: "DELETE" },
    );
    $("#task-dialog").close();
    showToast("Task deleted");
    await refreshAfterMutation();
  } catch (error) {
    showToast(error.message, true);
  }
}

async function addComment() {
  if (!state.editingTaskId) return;
  const input = $("#comment-body");
  const body = input.value.trim();
  if (!body) {
    input.focus();
    return;
  }
  const button = $("#add-comment");
  button.disabled = true;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(state.editingTaskId)}/comments${projectQuery(state.selected)}`,
      { method: "POST", body: { body } },
    );
    input.value = "";
    await refreshBoardInPlace();
    const task = findTask(state.editingTaskId);
    if (task) renderComments(task);
    showToast("Comment added");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function deleteComment(commentId) {
  if (!state.editingTaskId) return;
  if (!confirm("Delete this comment?")) return;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(state.editingTaskId)}/comments/${encodeURIComponent(commentId)}${projectQuery(state.selected)}`,
      { method: "DELETE" },
    );
    await refreshBoardInPlace();
    const task = findTask(state.editingTaskId);
    if (task) renderComments(task);
    else $("#task-dialog").close();
    showToast("Comment deleted");
  } catch (error) {
    showToast(error.message, true);
  }
}

async function createWorkspaceBoard() {
  const button = $("#create-root-board");
  button.disabled = true;
  try {
    const project = await api("/api/projects", {
      method: "POST",
      body: { name: basename(state.root) || "Workspace", directory: "." },
    });
    await refreshProjects();
    await selectProject(project.id);
    showToast("Board created");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

function openWorkspaceDialog() {
  $("#workspace-path").value = state.root || "";
  $("#workspace-error").hidden = true;
  const dialog = $("#workspace-dialog");
  if (!dialog.open) dialog.showModal();
  $("#workspace-path").focus();
  $("#workspace-path").select();
}

async function saveWorkspace(event) {
  event.preventDefault();
  const root = $("#workspace-path").value.trim();
  if (!root) return;
  const submit = $("#workspace-form button[type='submit']");
  submit.disabled = true;
  $("#workspace-error").hidden = true;
  try {
    const data = await api("/api/workspace", { method: "POST", body: { root } });
    state.root = data.root;
    state.projects = data.projects;
    state.selected = ".";
    $("#workspace-dialog").close();
    renderProjectOptions();
    const known = new Set(state.projects.map((project) => project.id));
    const preferred = storedProject();
    const selected =
      preferred && known.has(preferred) ? preferred : state.projects[0]?.id ?? ".";
    await selectProject(selected, { persist: false });
    showToast(`Workspace: ${data.root}`);
  } catch (error) {
    const box = $("#workspace-error");
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

function openProjectDialog() {
  $("#project-name").value = "";
  $("#project-directory").value = "";
  $("#project-error").hidden = true;
  $("#project-dialog").showModal();
  $("#project-name").focus();
}

async function createProject(event) {
  event.preventDefault();
  const name = $("#project-name").value.trim();
  if (!name) return;
  const directory = $("#project-directory").value.trim();
  const submit = $("#project-form button[type='submit']");
  submit.disabled = true;
  $("#project-error").hidden = true;
  try {
    const project = await api("/api/projects", {
      method: "POST",
      body: { name, directory: directory || undefined },
    });
    $("#project-dialog").close();
    await refreshProjects();
    await selectProject(project.id);
    showToast(`Created ${project.name}`);
  } catch (error) {
    const box = $("#project-error");
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

function bindEvents() {
  $("#settings").addEventListener("click", openWorkspaceDialog);
  $("#workspace-form").addEventListener("submit", saveWorkspace);
  $("#board").addEventListener("click", (event) => {
    const add = event.target.closest("[data-add-status]");
    if (!add) return;
    event.preventDefault();
    openTaskDialog(null, add.dataset.addStatus);
  });
  $("#new-task").addEventListener("click", () => {
    if (state.board?.exists) openTaskDialog(null);
    else showToast("Create a board first", true);
  });
  $("#new-project").addEventListener("click", openProjectDialog);
  $("#refresh").addEventListener("click", () => {
    refreshBoard()
      .then(() => showToast("Board refreshed"))
      .catch((error) => showToast(error.message, true));
  });
  $("#create-root-board").addEventListener("click", createWorkspaceBoard);
  $("#task-form").addEventListener("submit", saveTask);
  $("#delete-task").addEventListener("click", deleteCurrentTask);
  $("#add-comment").addEventListener("click", addComment);
  $("#project-form").addEventListener("submit", createProject);
  $("#comment-body").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      addComment();
    }
  });
  $("#comment-list").addEventListener("click", (event) => {
    const button = event.target.closest(".comment-delete");
    if (button) deleteComment(button.dataset.commentId);
  });
  for (const button of document.querySelectorAll("[data-close-dialog]")) {
    button.addEventListener("click", () => {
      document.getElementById(button.dataset.closeDialog)?.close();
    });
  }
  $("#task-dialog").addEventListener("close", () => {
    state.editingTaskId = null;
  });
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    const target = event.target;
    if (target instanceof Element && target.closest("input, textarea, select, dialog")) {
      return;
    }
    if (event.key.toLowerCase() === "n" && state.board?.exists) {
      event.preventDefault();
      openTaskDialog(null);
    }
  });
}

async function init() {
  bindEvents();
  try {
    const workspace = await api("/api/workspace");
    state.root = workspace.root ?? "";
    renderWorkspaceName();
    if (!workspace.configured) {
      $("#board-path").textContent = "No workspace";
      setStatus("Choose a workspace folder");
      renderProjectOptions();
      renderTaskIndex();
      openWorkspaceDialog();
      return;
    }
    await refreshProjects();
    const known = new Set(state.projects.map((project) => project.id));
    let selected = storedProject();
    if (!selected || !known.has(selected)) {
      selected = state.projects[0]?.id ?? ".";
    }
    await selectProject(selected, { persist: false });
  } catch (error) {
    setStatus("Failed to load");
    showToast(error.message, true);
  }
}


setInterval(async () => {
  if (
    document.hidden ||
    state.dragId ||
    document.querySelector("dialog[open]")
  ) {
    return;
  }
  try {
    await refreshBoard();
  } catch {
    // A background refresh must never interrupt local editing.
  }
}, 20_000);

// The service makes a new session token when it restarts (plugin update,
// reinstall, host reload). A page loaded before that keeps the old cookie and
// would sit on a 401; reload once so it picks up the new token and assets.
setInterval(async () => {
  if (document.hidden) return;
  try {
    const response = await fetch("/api/health", {
      cache: "no-store",
      headers: TOKEN ? { "x-taskboard-token": TOKEN } : {},
    });
    if (response.status === 401) location.reload();
  } catch {
    // service restarting: try again on the next beat
  }
}, 15_000);
init();

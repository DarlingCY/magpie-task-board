const ALL_TASKS = "*";
const STATUS_LABELS = {
  confirm: "待确认",
  todo: "待办",
  "in-progress": "进行中",
  acceptance: "待验收",
};
const PRIORITY_LABELS = { none: "无", low: "低", medium: "中", high: "高" };

const state = {
  projects: [],
  selected: ALL_TASKS,
  board: null,
  editingTaskId: null,
  editingProject: null,
  dragId: null,
  dragProject: null,
  dragStatus: null,
  autoRefresh: true,
  suppressClickUntil: 0,
};

const $ = (selector) => document.querySelector(selector);
const projectQuery = (id) => `?project=${encodeURIComponent(id ?? "")}`;
const taskProjectId = (task) => task.projectId ?? state.selected;

/**
 * Human board moves: confirm only leaves to todo, acceptance is entered only
 * from in-progress, and acceptance leaves only through the reject action with
 * a comment. Staying in the same column is always allowed so tasks can be
 * reordered and edited.
 */
function moveBlockReason(from, to) {
  if (!from || from === to) return null;
  if (from === "acceptance") {
    return "待验收任务请使用「打回」并填写评论退回进行中";
  }
  if (from === "confirm" && to !== "todo") {
    return "待确认任务确认后只能转为待办";
  }
  if (to === "acceptance" && from !== "in-progress") {
    return "只有进行中的任务可以移入待验收";
  }
  return null;
}

const TOKEN =
  document.querySelector('meta[name="taskboard-token"]')?.content ?? "";

const PENDING_ASSET_PREFIX = ".taskboard/assets/pending-";
const CLIPBOARD_IMAGE_LIMIT = 10 * 1024 * 1024;
const CLIPBOARD_TOTAL_LIMIT = 20 * 1024 * 1024;
const CLIPBOARD_MAX_FILES = 8;

/** Draft screenshots live only in memory until the task or comment is saved. */
const pendingAssets = {
  description: new Map(),
  comment: new Map(),
};
let pendingAssetSerial = 0;

const toastState = { timer: null };
const projectMenuState = { project: null, trigger: null };

const AUTO_REFRESH_KEY = "taskboard.auto-refresh";
const AUTO_REFRESH_MS = 15_000;

function storedAutoRefresh() {
  try {
    const value = localStorage.getItem(AUTO_REFRESH_KEY);
    return value === null ? true : value === "1";
  } catch {
    return true;
  }
}

function rememberAutoRefresh(enabled) {
  try {
    localStorage.setItem(AUTO_REFRESH_KEY, enabled ? "1" : "0");
  } catch {
    // Sandboxed frames have no storage; the choice lasts for this page.
  }
}

function clipboardImageExtension(type) {
  if (type === "image/jpeg") return "jpg";
  if (type === "image/gif") return "gif";
  if (type === "image/webp") return "webp";
  return "png";
}

function releasePendingAsset(surface, path) {
  const entry = pendingAssets[surface]?.get(path);
  if (!entry) return;
  URL.revokeObjectURL(entry.url);
  pendingAssets[surface].delete(path);
}

function releasePendingScreenshots(surface, paths) {
  for (const path of paths) releasePendingAsset(surface, path);
}

function releaseAllPendingAssets() {
  for (const surface of Object.keys(pendingAssets)) {
    releasePendingScreenshots(surface, [...pendingAssets[surface].keys()]);
  }
}

function pendingAssetPreview(path) {
  for (const surface of Object.keys(pendingAssets)) {
    const entry = pendingAssets[surface].get(path);
    if (entry) return entry.url;
  }
  return null;
}

/** Image files carried by a paste event; empty for ordinary text pastes. */
function clipboardImages(event) {
  const data = event.clipboardData;
  if (!data) return [];
  const files = [];
  for (const item of data.items) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

function insertPastedScreenshots(textarea, surface, files) {
  const map = pendingAssets[surface];
  let total = 0;
  for (const entry of map.values()) total += entry.blob.size;
  const accepted = [];
  for (const file of files) {
    if (file.size > CLIPBOARD_IMAGE_LIMIT) {
      showToast("单张截图不能超过 10 MB", true);
      continue;
    }
    if (map.size >= CLIPBOARD_MAX_FILES) {
      showToast(`一次最多 ${CLIPBOARD_MAX_FILES} 张截图`, true);
      break;
    }
    if (total + file.size > CLIPBOARD_TOTAL_LIMIT) {
      showToast("截图总大小不能超过 20 MB", true);
      break;
    }
    pendingAssetSerial += 1;
    const extension = clipboardImageExtension(file.type);
    const path = `${PENDING_ASSET_PREFIX}${Date.now().toString(36)}-${pendingAssetSerial}.${extension}`;
    map.set(path, {
      blob: file,
      url: URL.createObjectURL(file),
      name: file.name || `screenshot-${pendingAssetSerial}.${extension}`,
    });
    total += file.size;
    accepted.push(path);
  }
  if (accepted.length === 0) return;

  const firstLabel = map.size - accepted.length + 1;
  const block = accepted
    .map((path, index) => `![截图 ${firstLabel + index}](${path})`)
    .join("\n\n");
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const before = textarea.value.slice(0, start);
  const after = textarea.value.slice(end);
  const lead = before === "" || before.endsWith("\n") ? "" : "\n\n";
  const trail = after === "" || after.startsWith("\n") ? "" : "\n\n";
  textarea.setRangeText(`${lead}${block}${trail}`, start, end, "end");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
}

function handleScreenshotPaste(event, surface) {
  const files = clipboardImages(event);
  if (files.length === 0) return;
  const textarea = event.currentTarget;
  if (!(textarea instanceof HTMLTextAreaElement)) return;
  event.preventDefault();
  insertPastedScreenshots(textarea, surface, files);
}

function pendingPathsInText(surface, text) {
  return [...pendingAssets[surface].keys()].filter((path) => text.includes(path));
}

/** Uploads only the drafts still referenced by `text`, then rewrites them. */
async function uploadPendingScreenshots(projectId, surface, text) {
  const paths = pendingPathsInText(surface, text);
  if (paths.length === 0) return { text, paths };
  const map = pendingAssets[surface];
  const form = new FormData();
  form.append("surface", surface);
  for (const path of paths) {
    form.append("file", map.get(path).blob, map.get(path).name);
  }
  const options = { method: "POST", headers: {}, body: form };
  if (TOKEN) options.headers["x-taskboard-token"] = TOKEN;
  const response = await fetch(
    `/api/projects/assets${projectQuery(projectId)}`,
    options,
  );
  const raw = await response.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = { error: raw };
  }
  if (!response.ok) {
    throw new Error(data?.error || `截图保存失败（${response.status}）`);
  }
  const assets = Array.isArray(data?.assets) ? data.assets : [];
  if (assets.length !== paths.length) {
    throw new Error("截图保存结果不完整，请重试");
  }
  let next = text;
  for (let index = 0; index < paths.length; index += 1) {
    const asset = assets[index];
    if (!asset || typeof asset.path !== "string" || !asset.path) {
      throw new Error("截图保存结果无效，请重试");
    }
    next = next.split(paths[index]).join(asset.path);
  }
  return { text: next, paths };
}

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

function formatDate(iso, withTime = false) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return withTime
    ? date.toLocaleString("zh-CN", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
    : date.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

async function refreshProjects() {
  const data = await api("/api/projects");
  state.projects = data.projects ?? [];
  renderProjectOptions();
  updateAllTasksCount();
  syncProjectSelection();
}

function updateAllTasksCount() {
  const total = state.projects.reduce(
    (sum, project) => sum + project.counts.total,
    0,
  );
  const count = $("#all-count");
  count.textContent = String(total);
  count.hidden = total === 0;
}

function renderProjectOptions() {
  closeProjectMenu();
  const list = $("#project-list");
  list.replaceChildren();
  if (state.projects.length === 0) {
    const empty = document.createElement("p");
    empty.className = "project-empty";
    empty.textContent = "还没有项目";
    list.append(empty);
    return;
  }
  for (const project of state.projects) list.append(createProjectRow(project));
}

function createProjectRow(project) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "project";
  button.dataset.projectId = project.id;
  button.setAttribute("aria-label", `打开 ${project.name}`);

  const name = document.createElement("span");
  name.className = "project-name";
  name.textContent = project.name;
  button.append(name);

  if (project.counts.total > 0) {
    const count = document.createElement("span");
    count.className = "project-count";
    count.textContent = String(project.counts.total);
    button.append(count);
  }

  button.addEventListener("click", () => {
    selectProject(project.id).catch((error) => showToast(error.message, true));
  });
  button.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    let x = event.clientX;
    let y = event.clientY;
    if (x === 0 && y === 0) {
      const rect = button.getBoundingClientRect();
      x = rect.left + 12;
      y = rect.bottom + 4;
    }
    openProjectMenu(project, button, x, y);
  });

  return button;
}

function openProjectMenu(project, trigger, x, y) {
  closeProjectMenu();
  const menu = $("#project-menu");
  projectMenuState.project = project;
  projectMenuState.trigger = trigger;
  trigger.classList.add("context-open");
  menu.hidden = false;
  const left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  $("#project-menu-delete").focus();
}

function closeProjectMenu(refocus = false) {
  const menu = $("#project-menu");
  if (menu.hidden) return;
  menu.hidden = true;
  projectMenuState.trigger?.classList.remove("context-open");
  const trigger = projectMenuState.trigger;
  projectMenuState.project = null;
  projectMenuState.trigger = null;
  if (refocus && trigger?.isConnected) trigger.focus();
}

function syncProjectSelection() {
  for (const row of document.querySelectorAll(".project")) {
    const active = row.dataset.projectId === state.selected;
    row.classList.toggle("active", active);
    if (active) row.setAttribute("aria-current", "page");
    else row.removeAttribute("aria-current");
  }
}

async function selectProject(id) {
  state.selected = id || ALL_TASKS;
  syncProjectSelection();
  await loadBoard();
}

async function loadBoard() {
  const view = await loadBoardView();
  state.board = view;
  if (state.selected !== ALL_TASKS) {
    state.selected = view.project.id;
    ensureProjectOption(view.project);
  }
  syncProjectSelection();
  renderHeader();
  renderBoard();
}

function loadBoardView() {
  return api(
    state.selected === ALL_TASKS
      ? "/api/board?all=1"
      : `/api/board${projectQuery(state.selected)}`,
  );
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
  const noProjects = state.projects.length === 0;
  const showEmpty = noProjects || !state.board?.exists;
  $("#empty-board").hidden = !showEmpty;
  $("#board").hidden = showEmpty;
  if (!showEmpty) return;
  $("#empty-title").textContent = noProjects
    ? "还没有项目"
    : "找不到 TaskBoard.md";
  $("#empty-copy").textContent = noProjects
    ? "添加一个项目文件夹，看板会在里面创建 TaskBoard.md。"
    : "重新添加这个项目文件夹即可重新创建 TaskBoard.md。";
  $("#empty-add-project").textContent = noProjects ? "添加项目" : "重新添加";
}

function renderBoard() {
  const container = $("#board");
  const board = state.board;
  if (!board || !board.exists) {
    container.replaceChildren();
    return;
  }
  const scrollTops = new Map(
    [...container.querySelectorAll(".column")].map((column) => [
      column.dataset.status,
      column.querySelector(".cards")?.scrollTop ?? 0,
    ]),
  );
  container.replaceChildren(...board.columns.map(renderColumn));
  for (const column of container.querySelectorAll(".column")) {
    const cards = column.querySelector(".cards");
    if (cards) cards.scrollTop = scrollTops.get(column.dataset.status) ?? 0;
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
  header.append(dot, title, count);
  if (column.status !== "acceptance") {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "icon-btn column-add";
    add.dataset.addStatus = column.status;
    add.title = `添加任务到${title.textContent}`;
    add.setAttribute("aria-label", `添加任务到${title.textContent}`);
    add.textContent = "+";
    header.append(add);
  }

  const cards = document.createElement("div");
  cards.className = "cards";
  if (column.tasks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "column-empty";
    empty.textContent = "拖拽任务到这里";
    cards.append(empty);
  } else {
    for (const task of column.tasks) cards.append(renderCard(task));
  }

  section.addEventListener("dragover", (event) => {
    if (!state.dragId) return;
    if (moveBlockReason(state.dragStatus, column.status)) {
      event.dataTransfer.dropEffect = "none";
      return;
    }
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
    const drag = readDragPayload(event);
    if (!drag.taskId) return;
    const projectId =
      drag.projectId ?? (state.selected === ALL_TASKS ? null : state.selected);
    if (!projectId) return;
    const draggedStatus =
      state.dragStatus ?? findTask(drag.taskId, projectId)?.status;
    const blockReason = moveBlockReason(draggedStatus, column.status);
    if (blockReason) {
      showToast(blockReason, true);
      return;
    }
    const position = dropPosition(cards, event.clientY, projectId);
    try {
      await api(
        `/api/tasks/${encodeURIComponent(drag.taskId)}/move${projectQuery(projectId)}`,
        {
          method: "POST",
          body: { status: column.status, position },
        },
      );
      await refreshAfterMutation();
      showToast(`已移动到${STATUS_LABELS[column.status] ?? column.status}`);
    } catch (error) {
      showToast(error.message, true);
    }
  });

  section.append(header, cards);
  return section;
}

function dropPosition(container, clientY, projectId) {
  const cards = [...container.querySelectorAll(".card:not(.dragging)")];
  let index = 0;
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) break;
    if (!projectId || card.dataset.projectId === projectId) index += 1;
  }
  return index;
}

function readDragPayload(event) {
  const raw = event.dataTransfer.getData("text/plain");
  if (raw) {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value.id === "string") {
        return {
          taskId: value.id,
          projectId: typeof value.project === "string" ? value.project : null,
        };
      }
    } catch {
      // Older pages dragged a bare task id.
    }
    return { taskId: raw, projectId: null };
  }
  return { taskId: state.dragId, projectId: state.dragProject };
}

function renderCard(task) {
  const fragment = $("#card-template").content.cloneNode(true);
  const card = fragment.querySelector(".card");
  card.dataset.taskId = task.id;
  const projectId = taskProjectId(task);
  card.dataset.projectId = projectId;
  const taskId = card.querySelector(".task-id");
  taskId.textContent = task.id;
  taskId.title = task.id;
  card.dataset.priority = task.priority;
  const priorityLabel = PRIORITY_LABELS[task.priority] ?? task.priority;
  card.setAttribute(
    "aria-label",
    `${task.title}${task.priority === "none" ? "" : `，优先级${priorityLabel}`} — 打开任务`,
  );

  const priority = card.querySelector(".priority-chip");
  if (task.priority !== "none") {
    priority.hidden = false;
    priority.dataset.priority = task.priority;
    priority.title = `优先级：${priorityLabel}`;
  }

  const comments = card.querySelector(".comment-count");
  if (task.comments.length > 0) {
    comments.hidden = false;
    comments.textContent = `${task.comments.length} 条评论`;
  }

  const cardTitle = card.querySelector(".card-title");
  cardTitle.textContent = task.title;
  cardTitle.title = task.title;
  const projectLabel = card.querySelector(".card-project");
  if (task.projectName) {
    projectLabel.hidden = false;
    projectLabel.textContent = task.projectName;
    projectLabel.title = task.projectName;
  }

  const reject = card.querySelector(".card-reject");
  if (task.status === "acceptance") {
    reject.hidden = false;
    reject.title = "打回任务";
    reject.setAttribute("aria-label", `打回任务 ${task.title}`);
    reject.addEventListener("click", (event) => {
      event.stopPropagation();
      openRejectDialog(task, projectId);
    });
  }

  if (projectLabel.hidden && comments.hidden && reject.hidden) {
    card.querySelector(".card-meta").hidden = true;
  }

  const updated = card.querySelector(".card-updated");
  updated.textContent = formatDate(task.updatedAt);
  updated.title = `Updated ${task.updatedAt}`;

  card.addEventListener("click", () => {
    if (Date.now() < state.suppressClickUntil) return;
    openTaskDialog(task);
  });
  card.addEventListener("keydown", (event) => {
    if (event.target !== card) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openTaskDialog(task);
    }
  });
  card.addEventListener("dragstart", (event) => {
    state.dragId = task.id;
    state.dragProject = projectId;
    state.dragStatus = task.status;
    state.suppressClickUntil = Date.now() + 200;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(
      "text/plain",
      JSON.stringify({ id: task.id, project: projectId }),
    );
    requestAnimationFrame(() => card.classList.add("dragging"));
  });
  card.addEventListener("dragend", () => {
    state.dragId = null;
    state.dragProject = null;
    state.dragStatus = null;
    state.suppressClickUntil = Date.now() + 200;
    card.classList.remove("dragging");
    document
      .querySelectorAll(".column.drop-target")
      .forEach((column) => column.classList.remove("drop-target"));
  });

  return fragment;
}

function findTask(taskId, projectId = state.selected) {
  if (!state.board?.columns) return null;
  for (const column of state.board.columns) {
    const task = column.tasks.find(
      (item) => item.id === taskId && taskProjectId(item) === projectId,
    );
    if (task) return task;
  }
  return null;
}

const selectWidgets = [];

function selectDecoration(selectId, value) {
  if (selectId === "task-priority") {
    const chip = document.createElement("span");
    chip.className = "priority-chip";
    chip.dataset.priority = value;
    for (let index = 0; index < 3; index += 1) {
      chip.append(document.createElement("i"));
    }
    return chip;
  }
  if (selectId === "task-status") {
    const dot = document.createElement("span");
    dot.className = "status-dot";
    dot.dataset.status = value;
    return dot;
  }
  return null;
}

function selectLabel(text) {
  const label = document.createElement("span");
  label.className = "select-option-label";
  label.textContent = text;
  return label;
}

function renderSelect(widget) {
  widget.list.replaceChildren(
    ...[...widget.select.options].map((option) => {
      const item = document.createElement("li");
      item.className = "select-option";
      item.tabIndex = -1;
      item.dataset.value = option.value;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(option.value === widget.select.value));
      if (option.disabled) {
        item.classList.add("disabled");
        item.dataset.disabled = "true";
        item.setAttribute("aria-disabled", "true");
      }
      const check = document.createElement("span");
      check.className = "check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = "✓";
      const decoration = selectDecoration(widget.select.id, option.value);
      if (decoration) item.append(decoration);
      item.append(selectLabel(option.textContent), check);
      return item;
    }),
  );
  const selected = widget.select.selectedOptions[0];
  widget.value.replaceChildren(
    ...(selected
      ? [
        selectDecoration(widget.select.id, selected.value),
        selectLabel(selected.textContent),
      ].filter((node) => node !== null)
      : []),
  );
}

function syncSelects() {
  for (const widget of selectWidgets) renderSelect(widget);
}

function openSelect(widget) {
  closeAllSelects();
  renderSelect(widget);
  widget.list.hidden = false;
  const rect = widget.trigger.getBoundingClientRect();
  widget.list.style.width = `${rect.width}px`;
  widget.list.style.left = `${rect.left}px`;
  let top = rect.bottom + 4;
  const height = widget.list.scrollHeight;
  if (top + height > window.innerHeight - 8 && rect.top - height - 4 > 8) {
    top = rect.top - height - 4;
  }
  widget.list.style.top = `${top}px`;
  widget.open = true;
  widget.trigger.setAttribute("aria-expanded", "true");
  const active =
    widget.list.querySelector(
      '.select-option[aria-selected="true"]:not(.disabled)',
    ) ?? widget.list.querySelector(".select-option:not(.disabled)");
  active?.focus();
}

function closeSelect(widget, refocus = false) {
  if (!widget.open) return;
  widget.open = false;
  widget.list.hidden = true;
  widget.trigger.setAttribute("aria-expanded", "false");
  if (refocus) widget.trigger.focus();
}

function closeAllSelects() {
  for (const widget of selectWidgets) closeSelect(widget);
}

function chooseSelectOption(widget, option) {
  if (option.classList.contains("disabled")) return;
  widget.select.value = option.dataset.value;
  widget.select.dispatchEvent(new Event("change", { bubbles: true }));
  renderSelect(widget);
  closeSelect(widget, true);
}

function focusSelectOption(widget, delta) {
  const options = [
    ...widget.list.querySelectorAll(".select-option:not(.disabled)"),
  ];
  if (options.length === 0) return;
  const index = options.indexOf(document.activeElement);
  const next =
    index < 0
      ? delta < 0
        ? options.length - 1
        : 0
      : (index + delta + options.length) % options.length;
  options[next].focus();
}

function setupSelect(wrapper) {
  const widget = {
    wrapper,
    select: wrapper.querySelector("select"),
    trigger: wrapper.querySelector(".select-trigger"),
    value: wrapper.querySelector(".select-value"),
    list: wrapper.querySelector(".select-list"),
    open: false,
  };
  selectWidgets.push(widget);
  widget.trigger.addEventListener("click", () => {
    if (widget.open) closeSelect(widget, true);
    else openSelect(widget);
  });
  widget.trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openSelect(widget);
    }
  });
  widget.list.addEventListener("click", (event) => {
    const option = event.target.closest(".select-option");
    if (option) chooseSelectOption(widget, option);
  });
  widget.list.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusSelectOption(widget, event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter" || event.key === " ") {
      const option = event.target.closest(".select-option");
      if (!option) return;
      event.preventDefault();
      chooseSelectOption(widget, option);
    }
  });
  renderSelect(widget);
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const IMAGE_PLACEHOLDER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** Markup for ![说明](地址); the src arrives already HTML-escaped. */
function imageMarkup(alt, src) {
  const value = src.trim();
  if (/^https?:\/\//i.test(value)) {
    return `<img class="markdown-image" src="${value}" alt="${alt}" data-external="1" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`;
  }
  const projectPath =
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.startsWith("\\") &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value);
  if (projectPath) {
    return `<img class="markdown-image" src="${IMAGE_PLACEHOLDER}" alt="${alt}" data-project-path="${value}" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`;
  }
  return `<span class="markdown-image-fallback" title="${value}">${alt || "图片"} · 不支持该图片地址</span>`;
}

function renderInlineMarkdown(text) {
  const tokens = [];
  const tokenize = (html) => {
    tokens.push(html);
    return `\u0001${tokens.length - 1}\u0002`;
  };
  let html = escapeHtml(text);
  html = html.replace(/`([^`\n]+)`/g, (_, code) =>
    tokenize(`<code>${code}</code>`),
  );
  html = html.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_, alt, src) =>
    tokenize(imageMarkup(alt, src)),
  );
  html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const safe = /^(https?:\/\/|mailto:)/i.test(url) ? url : "#";
    return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  html = html.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  return html.replace(/\u0001(\d+)\u0002/g, (_, index) => tokens[Number(index)] ?? "");
}

const projectImageCache = new Map();

async function requestProjectImage(projectId, path) {
  const response = await fetch(
    `/api/projects/image?project=${encodeURIComponent(projectId)}&path=${encodeURIComponent(path)}`,
    { headers: TOKEN ? { "x-taskboard-token": TOKEN } : {} },
  );
  if (!response.ok) {
    let message = `图片无法加载（${response.status}）`;
    try {
      const data = JSON.parse(await response.text());
      if (data?.error) message = data.error;
    } catch {
      // Keep the status message when the server body is not JSON.
    }
    throw new Error(message);
  }
  return URL.createObjectURL(await response.blob());
}

/** Fetches project images with the board token header, never in the URL. */
function projectImageUrl(projectId, path) {
  const key = `${projectId}\u0000${path}`;
  let entry = projectImageCache.get(key);
  if (!entry) {
    entry = requestProjectImage(projectId, path);
    projectImageCache.set(key, entry);
    entry.catch(() => projectImageCache.delete(key));
  }
  return entry;
}

function replaceImageWithFallback(image, message) {
  const fallback = document.createElement("span");
  fallback.className = "markdown-image-fallback";
  fallback.title = image.dataset.projectPath || image.src;
  fallback.textContent = `${image.alt || "图片"} · ${message}`;
  image.replaceWith(fallback);
}

function hydrateMarkdownImages(root, projectId) {
  for (const image of root.querySelectorAll("img.markdown-image")) {
    image.addEventListener(
      "error",
      () => replaceImageWithFallback(image, "图片无法加载"),
      { once: true },
    );
    const path = image.dataset.projectPath;
    if (path === undefined) continue;
    if (path.startsWith(PENDING_ASSET_PREFIX)) {
      const url = pendingAssetPreview(path);
      if (url) image.src = url;
      else replaceImageWithFallback(image, "截图尚未保存");
      continue;
    }
    if (!projectId) {
      replaceImageWithFallback(image, "未选择项目，无法读取项目图片");
      continue;
    }
    projectImageUrl(projectId, path).then(
      (url) => {
        if (image.isConnected) image.src = url;
      },
      (error) => {
        if (image.isConnected) {
          replaceImageWithFallback(image, error.message || "图片无法加载");
        }
      },
    );
  }
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function stripSvgProlog(source) {
  let rest = String(source ?? "").trim();
  for (;;) {
    if (rest.startsWith("<?xml")) {
      const end = rest.indexOf("?>");
      if (end === -1) return "";
      rest = rest.slice(end + 2).trimStart();
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1) return "";
      rest = rest.slice(end + 3).trimStart();
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(rest)) {
      const end = rest.indexOf(">");
      if (end === -1) return "";
      rest = rest.slice(end + 1).trimStart();
      continue;
    }
    return rest;
  }
}

/** Returns static SVG markup safe to load through an <img>, or null when broken. */
function svgPreviewSource(source) {
  const rest = stripSvgProlog(source);
  const opening = /^<svg(\s[^>]*)?>/i.exec(rest);
  if (!opening) return null;
  const attributes = opening[1] ?? "";
  const candidate = /\bxmlns\s*=/i.test(attributes)
    ? rest
    : `<svg xmlns="${SVG_NAMESPACE}"${attributes}>${rest.slice(opening[0].length)}`;
  try {
    const parsed = new DOMParser().parseFromString(candidate, "image/svg+xml");
    const root = parsed.documentElement;
    if (!root || root.localName !== "svg" || root.namespaceURI !== SVG_NAMESPACE) {
      return null;
    }
    if (parsed.getElementsByTagName("parsererror").length > 0) return null;
  } catch {
    return null;
  }
  return candidate;
}

function svgFallbackBlock(source) {
  const wrapper = document.createElement("div");
  wrapper.className = "markdown-svg-fallback";
  const note = document.createElement("span");
  note.className = "markdown-svg-note";
  note.textContent = "SVG 无法预览，显示原始代码";
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = source;
  pre.append(code);
  wrapper.append(note, pre);
  return wrapper;
}

function svgPreviewImage(source) {
  const image = document.createElement("img");
  image.className = "markdown-svg";
  image.alt = "SVG 图形";
  image.decoding = "async";
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
  image.addEventListener(
    "error",
    () => image.replaceWith(svgFallbackBlock(source)),
    { once: true },
  );
  return image;
}

function renderMarkdown(source, context = {}) {
  const root = document.createElement("div");
  root.className = "markdown";
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  const push = (html) => root.insertAdjacentHTML("beforeend", html);
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (/^```/.test(line)) {
      const language = line.slice(3).trim();
      index += 1;
      const code = [];
      while (index < lines.length && !/^```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      const closed = index < lines.length;
      index += 1;
      const content = code.join("\n");
      if (/^svg$/i.test(language)) {
        const svg = closed ? svgPreviewSource(content) : null;
        root.append(svg ? svgPreviewImage(svg) : svgFallbackBlock(content));
        continue;
      }
      const pre = document.createElement("pre");
      const codeEl = document.createElement("code");
      codeEl.textContent = content;
      pre.append(codeEl);
      root.append(pre);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      push("<hr />");
      index += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote = [];
      while (index < lines.length) {
        const item = /^>\s?(.*)$/.exec(lines[index]);
        if (!item) break;
        quote.push(item[1]);
        index += 1;
      }
      push(`<blockquote>${quote.map(renderInlineMarkdown).join("<br />")}</blockquote>`);
      continue;
    }
    const ordered = /^\s*\d+\.\s+/.test(line);
    if (ordered || /^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (index < lines.length) {
        const item = ordered
          ? /^\s*\d+\.\s+(.*)$/.exec(lines[index])
          : /^\s*[-*+]\s+(.*)$/.exec(lines[index]);
        if (!item) break;
        items.push(`<li>${renderInlineMarkdown(item[1])}</li>`);
        index += 1;
      }
      push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
      continue;
    }
    const paragraph = [];
    while (index < lines.length && lines[index].trim()) {
      if (
        /^(#{1,6})\s+/.test(lines[index]) ||
        /^```/.test(lines[index]) ||
        /^>\s?/.test(lines[index]) ||
        /^\s*[-*+]\s+/.test(lines[index]) ||
        /^\s*\d+\.\s+/.test(lines[index])
      ) {
        break;
      }
      paragraph.push(lines[index]);
      index += 1;
    }
    push(`<p>${paragraph.map(renderInlineMarkdown).join("<br />")}</p>`);
  }
  hydrateMarkdownImages(root, context.projectId ?? null);
  return root;
}

function descriptionProjectId() {
  if (state.editingTaskId) {
    return (
      state.editingProject ??
      (state.selected === ALL_TASKS ? null : state.selected)
    );
  }
  const field = $("#task-project-field");
  if (!field.hidden) return $("#task-project").value || null;
  return state.selected === ALL_TASKS ? null : state.selected;
}

function renderDescriptionPreview() {
  const preview = $("#task-description-preview");
  const source = $("#task-description").value;
  preview.replaceChildren();
  if (!source.trim()) {
    const empty = document.createElement("p");
    empty.className = "markdown-empty";
    empty.textContent = "暂无描述。切换到「源码」添加内容。";
    preview.append(empty);
    return;
  }
  preview.append(renderMarkdown(source, { projectId: descriptionProjectId() }));
}

function autoGrowDescription() {
  const textarea = $("#task-description");
  textarea.style.height = "auto";
  const border = textarea.offsetHeight - textarea.clientHeight;
  textarea.style.height = `${textarea.scrollHeight + border}px`;
}

function setDescriptionMode(mode) {
  const sourceMode = mode === "source";
  const source = $("#task-description");
  const preview = $("#task-description-preview");
  source.hidden = !sourceMode;
  preview.hidden = sourceMode;
  for (const button of document.querySelectorAll("[data-description-mode]")) {
    const active = button.dataset.descriptionMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  if (sourceMode) {
    autoGrowDescription();
    source.focus();
  } else {
    renderDescriptionPreview();
  }
}

function toggleCommentMode(button) {
  const item = button.closest(".comment-item");
  const body = item?.querySelector(".comment-body");
  if (!item || !body) return;
  const task = findTask(state.editingTaskId, state.editingProject ?? state.selected);
  const comment = task?.comments.find((entry) => entry.id === button.dataset.commentId);
  if (!comment) return;
  if (body.dataset.mode === "source") {
    body.replaceChildren(
      renderMarkdown(comment.body, { projectId: taskProjectId(task) }),
    );
    body.dataset.mode = "preview";
    button.textContent = "源码";
  } else {
    const source = document.createElement("pre");
    source.className = "comment-source";
    source.textContent = comment.body;
    body.replaceChildren(source);
    body.dataset.mode = "source";
    button.textContent = "预览";
  }
}

function openTaskDialog(task, defaultStatus = "todo") {
  const creating = !task;
  if (creating && state.selected === ALL_TASKS && state.projects.length === 0) {
    showToast("先创建一个项目", true);
    return;
  }
  state.editingTaskId = task?.id ?? null;
  state.editingProject = task
    ? taskProjectId(task)
    : state.selected === ALL_TASKS
      ? null
      : state.selected;
  $("#task-dialog-title").textContent = task ? "编辑任务" : "新建任务";
  $("#task-title").value = task?.title ?? "";
  const statusSelect = $("#task-status");
  statusSelect.value = task?.status ?? defaultStatus;
  for (const option of statusSelect.options) {
    option.disabled = creating
      ? option.value === "acceptance"
      : moveBlockReason(task.status, option.value) !== null;
  }
  $("#task-priority").value = task?.priority ?? "none";
  $("#task-description").value = task?.description ?? "";
  const projectField = $("#task-project-field");
  projectField.hidden = !(creating && state.selected === ALL_TASKS);
  if (!projectField.hidden) {
    const select = $("#task-project");
    select.replaceChildren();
    for (const project of state.projects) {
      const option = document.createElement("option");
      option.value = project.id;
      option.textContent = project.name;
      select.append(option);
    }
    select.value = state.projects[0]?.id ?? "";
    state.editingProject = select.value || null;
  }
  $("#task-error").hidden = true;
  $("#delete-task").hidden = !task;
  $("#reject-task").hidden = !task || task.status !== "acceptance";
  $("#comments-section").hidden = !task;
  $("#comment-body").value = "";
  $("#comment-list").replaceChildren();
  if (task) renderComments(task);
  syncSelects();
  setDescriptionMode("preview");

  const dialog = $("#task-dialog");
  if (!dialog.open) dialog.showModal();
  const title = $("#task-title");
  title.focus();
  title.setSelectionRange(title.value.length, title.value.length);
}

function renderComments(task) {
  const list = $("#comment-list");
  list.replaceChildren();
  $("#comment-total").textContent = String(task.comments.length);

  if (task.comments.length === 0) {
    const empty = document.createElement("li");
    empty.className = "comment-empty";
    empty.textContent = "暂无评论。";
    list.append(empty);
    return;
  }

  for (const comment of task.comments) {
    const item = document.createElement("li");
    item.className = "comment-item";

    const content = document.createElement("div");
    content.className = "comment-content";
    const body = document.createElement("div");
    body.className = "comment-body";
    body.dataset.mode = "preview";
    body.append(
      renderMarkdown(comment.body, { projectId: taskProjectId(task) }),
    );
    const meta = document.createElement("div");
    meta.className = "comment-meta";
    const time = document.createElement("time");
    time.className = "comment-time";
    time.dateTime = comment.createdAt;
    time.textContent = formatDate(comment.createdAt, true);
    const mode = document.createElement("button");
    mode.type = "button";
    mode.className = "comment-mode";
    mode.dataset.commentId = comment.id;
    mode.textContent = "源码";
    meta.append(time, mode);
    content.append(body, meta);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "comment-delete";
    remove.dataset.commentId = comment.id;
    remove.setAttribute("aria-label", "删除评论");
    remove.textContent = "×";

    item.append(content, remove);
    list.append(item);
  }
}

async function refreshBoardInPlace() {
  const view = await loadBoardView();
  state.board = view;
  if (state.selected !== ALL_TASKS) state.selected = view.project.id;
  renderHeader();
  renderBoard();
}

async function refreshBoard() {
  await refreshProjects();
  if (state.projects.length === 0) {
    await selectAllOrEmpty();
    return;
  }
  await loadBoard();
}

async function refreshNow() {
  const button = $("#refresh-board");
  if (button.classList.contains("spinning")) return;
  button.classList.add("spinning");
  try {
    await refreshBoard();
    showToast("看板已刷新");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.classList.remove("spinning");
  }
}

function applyAutoRefreshState() {
  const enabled = state.autoRefresh;
  const button = $("#auto-refresh");
  button.setAttribute("aria-pressed", String(enabled));
  button.title = enabled ? "自动刷新：开（每 15 秒）" : "自动刷新：已关闭";
  $("#auto-refresh-label").textContent = enabled ? "自动" : "已暂停";
}

function setAutoRefresh(enabled) {
  state.autoRefresh = enabled;
  rememberAutoRefresh(enabled);
  applyAutoRefreshState();
  if (enabled) void refreshNow();
}

async function refreshAfterMutation() {
  await refreshProjects();
  await loadBoard();
}

function currentTaskPayload() {
  return {
    title: $("#task-title").value.trim(),
    description: $("#task-description").value,
    status: $("#task-status").value,
    priority: $("#task-priority").value,
  };
}

async function saveTask(event) {
  event.preventDefault();
  const submit = $("#save-task");
  const payload = currentTaskPayload();
  if (!payload.title) {
    $("#task-title").focus();
    return;
  }

  submit.disabled = true;
  $("#task-error").hidden = true;
  try {
    const editingId = state.editingTaskId;
    const projectId = editingId
      ? state.editingProject
      : state.selected === ALL_TASKS
        ? $("#task-project").value
        : state.selected;
    if (!projectId) {
      throw new Error("请选择项目。");
    }
    const upload = await uploadPendingScreenshots(
      projectId,
      "description",
      payload.description,
    );
    payload.description = upload.text;
    if (editingId) {
      await api(
        `/api/tasks/${encodeURIComponent(editingId)}${projectQuery(projectId)}`,
        { method: "PATCH", body: payload },
      );
    } else {
      await api(`/api/tasks${projectQuery(projectId)}`, {
        method: "POST",
        body: payload,
      });
    }
    releasePendingScreenshots("description", upload.paths);
    $("#task-dialog").close();
    showToast(editingId ? "任务已保存" : "任务已创建");
    await refreshAfterMutation();
  } catch (error) {
    const box = $("#task-error");
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

const confirmState = { resolve: null };

function askConfirm(message) {
  const dialog = $("#confirm-dialog");
  $("#confirm-message").textContent = message;
  return new Promise((resolve) => {
    confirmState.resolve = resolve;
    if (!dialog.open) dialog.showModal();
    $("#confirm-ok").focus();
  });
}

function settleConfirm(value) {
  const resolve = confirmState.resolve;
  confirmState.resolve = null;
  const dialog = $("#confirm-dialog");
  if (dialog.open) dialog.close();
  resolve?.(value);
}

async function deleteCurrentTask() {
  if (!state.editingTaskId) return;
  if (!(await askConfirm("删除这个任务及其评论？"))) return;
  try {
    const projectId = state.editingProject ?? state.selected;
    await api(
      `/api/tasks/${encodeURIComponent(state.editingTaskId)}${projectQuery(projectId)}`,
      { method: "DELETE" },
    );
    $("#task-dialog").close();
    showToast("任务已删除");
    await refreshAfterMutation();
  } catch (error) {
    showToast(error.message, true);
  }
}

const rejectState = { task: null, projectId: null };

function openRejectDialog(task, projectId) {
  rejectState.task = task;
  rejectState.projectId = projectId;
  $("#reject-target").textContent = `${task.id} · ${task.title}`;
  $("#reject-comment").value = "";
  $("#reject-error").hidden = true;
  $("#reject-submit").disabled = false;
  const dialog = $("#reject-dialog");
  if (!dialog.open) dialog.showModal();
  $("#reject-comment").focus();
}

async function submitReject(event) {
  event?.preventDefault();
  const task = rejectState.task;
  const projectId = rejectState.projectId;
  if (!task || !projectId) return;
  const input = $("#reject-comment");
  const box = $("#reject-error");
  const comment = input.value.trim();
  if (!comment) {
    box.textContent = "请填写打回原因。";
    box.hidden = false;
    input.focus();
    return;
  }
  const submit = $("#reject-submit");
  if (submit.disabled) return;
  submit.disabled = true;
  box.hidden = true;
  try {
    await api(
      `/api/tasks/${encodeURIComponent(task.id)}/reject${projectQuery(projectId)}`,
      { method: "POST", body: { comment } },
    );
    const dialog = $("#reject-dialog");
    if (dialog.open) dialog.close();
    const taskDialog = $("#task-dialog");
    if (taskDialog.open) taskDialog.close();
    showToast("任务已打回进行中");
    await refreshAfterMutation();
  } catch (error) {
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    submit.disabled = false;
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
    const projectId = state.editingProject ?? state.selected;
    const upload = await uploadPendingScreenshots(projectId, "comment", body);
    await api(
      `/api/tasks/${encodeURIComponent(state.editingTaskId)}/comments${projectQuery(projectId)}`,
      { method: "POST", body: { body: upload.text } },
    );
    releasePendingScreenshots("comment", upload.paths);
    input.value = "";
    await refreshBoardInPlace();
    const task = findTask(state.editingTaskId, projectId);
    if (task) renderComments(task);
    showToast("评论已添加");
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function deleteComment(commentId) {
  if (!state.editingTaskId) return;
  if (!(await askConfirm("删除这条评论？"))) return;
  try {
    const projectId = state.editingProject ?? state.selected;
    await api(
      `/api/tasks/${encodeURIComponent(state.editingTaskId)}/comments/${encodeURIComponent(commentId)}${projectQuery(projectId)}`,
      { method: "DELETE" },
    );
    await refreshBoardInPlace();
    const task = findTask(state.editingTaskId, projectId);
    if (task) renderComments(task);
    else $("#task-dialog").close();
    showToast("评论已删除");
  } catch (error) {
    showToast(error.message, true);
  }
}

async function selectAllOrEmpty() {
  state.selected = ALL_TASKS;
  if (state.projects.length > 0) {
    await selectProject(ALL_TASKS);
    return;
  }
  state.board = null;
  syncProjectSelection();
  renderHeader();
  renderBoard();
}

async function removeProject(project) {
  const confirmed = await askConfirm(
    `移除项目「${project.name}」？只会取消注册，不会删除文件夹或 TaskBoard.md。`,
  );
  if (!confirmed) return;
  try {
    await api("/api/projects/remove", {
      method: "POST",
      body: { project: project.id },
    });
    await refreshProjects();
    if (state.selected === ALL_TASKS || state.selected === project.id) {
      await selectAllOrEmpty();
    }
    showToast(`已移除 ${project.name}`);
  } catch (error) {
    showToast(error.message, true);
  }
}

function folderBasename(directory) {
  const trimmed = String(directory ?? "").replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function openAddProjectDialog() {
  $("#project-directory").value = "";
  $("#project-name").value = "";
  $("#project-name").placeholder = "stock";
  $("#project-error").hidden = true;
  const browse = $("#browse-project");
  browse.disabled = false;
  browse.textContent = "选择文件夹";
  const dialog = $("#project-dialog");
  if (!dialog.open) dialog.showModal();
  $("#project-directory").focus();
}

async function pickProjectDirectory() {
  const button = $("#browse-project");
  const box = $("#project-error");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "选择中…";
  box.hidden = true;
  try {
    const data = await api("/api/projects/pick-directory", {
      method: "POST",
      body: { directory: $("#project-directory").value.trim() },
    });
    if (!$("#project-dialog").open) return;
    if (data?.directory) {
      const input = $("#project-directory");
      input.value = data.directory;
      $("#project-name").placeholder = folderBasename(data.directory) || "stock";
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  } catch (error) {
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "选择文件夹";
  }
}

async function addProject(event) {
  event.preventDefault();
  const directory = $("#project-directory").value.trim();
  const box = $("#project-error");
  if (!directory) {
    box.textContent = "请输入项目文件夹的绝对路径。";
    box.hidden = false;
    $("#project-directory").focus();
    return;
  }
  const name = $("#project-name").value.trim();
  const submit = $("#add-project");
  if (submit.disabled) return;
  submit.disabled = true;
  submit.textContent = "添加中…";
  box.hidden = true;
  try {
    const data = await api("/api/projects/add", {
      method: "POST",
      body: name ? { directory, name } : { directory },
    });
    const project = data.project;
    if (!project?.id) throw new Error("服务器返回的项目数据不完整。");
    await refreshProjects();
    await selectProject(project.id);
    $("#project-dialog").close();
    showToast(`已添加 ${project.name ?? project.id}`);
  } catch (error) {
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    submit.disabled = false;
    submit.textContent = "添加";
  }
}

function bindEvents() {
  for (const wrapper of document.querySelectorAll(".select")) setupSelect(wrapper);
  document.addEventListener("pointerdown", (event) => {
    for (const widget of selectWidgets) {
      if (widget.open && !widget.wrapper.contains(event.target)) closeSelect(widget);
    }
    const menu = $("#project-menu");
    if (!menu.hidden && !menu.contains(event.target)) closeProjectMenu();
  });
  window.addEventListener("resize", () => {
    closeAllSelects();
    closeProjectMenu();
  });
  window.addEventListener("blur", () => closeProjectMenu());
  $("#project-list").addEventListener("scroll", () => closeProjectMenu());
  $("#task-dialog .dialog-body").addEventListener("scroll", closeAllSelects);
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      if (!$("#project-menu").hidden) {
        event.preventDefault();
        event.stopPropagation();
        closeProjectMenu(true);
        return;
      }
      const widget = selectWidgets.find((item) => item.open);
      if (!widget) return;
      event.preventDefault();
      event.stopPropagation();
      closeSelect(widget, true);
    },
    true,
  );
  $("#project-menu-delete").addEventListener("click", () => {
    const project = projectMenuState.project;
    closeProjectMenu();
    if (!project) return;
    removeProject(project).catch((error) => showToast(error.message, true));
  });
  $("#project-menu").addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...$("#project-menu").querySelectorAll(".context-menu-item")];
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next =
      index < 0
        ? delta < 0
          ? items.length - 1
          : 0
        : (index + delta + items.length) % items.length;
    items[next].focus();
  });
  state.autoRefresh = storedAutoRefresh();
  applyAutoRefreshState();
  $("#refresh-board").addEventListener("click", () => {
    void refreshNow();
  });
  $("#auto-refresh").addEventListener("click", () => {
    setAutoRefresh(!state.autoRefresh);
  });
  $("#add-project").addEventListener("click", addProject);
  $("#save-task").addEventListener("click", saveTask);
  $("#all-tasks").addEventListener("click", () => {
    selectProject(ALL_TASKS).catch((error) => showToast(error.message, true));
  });
  $("#toggle-projects").addEventListener("click", () => {
    const list = $("#project-list");
    const expanded = list.hidden;
    list.hidden = !expanded;
    $("#toggle-projects").setAttribute("aria-expanded", String(expanded));
  });
  $("#board").addEventListener("click", (event) => {
    const add = event.target.closest("[data-add-status]");
    if (!add) return;
    event.preventDefault();
    openTaskDialog(null, add.dataset.addStatus);
  });
  $("#new-project").addEventListener("click", openAddProjectDialog);
  $("#empty-add-project").addEventListener("click", openAddProjectDialog);
  $("#browse-project").addEventListener("click", pickProjectDirectory);
  $("#task-form").addEventListener("submit", saveTask);
  $("#delete-task").addEventListener("click", deleteCurrentTask);
  $("#reject-task").addEventListener("click", () => {
    const projectId = state.editingProject ?? state.selected;
    const task = findTask(state.editingTaskId, projectId);
    if (!task) return;
    openRejectDialog(task, taskProjectId(task));
  });
  $("#reject-form").addEventListener("submit", submitReject);
  $("#reject-dialog").addEventListener("close", () => {
    if ($("#reject-dialog").open) return;
    rejectState.task = null;
    rejectState.projectId = null;
  });
  $("#add-comment").addEventListener("click", addComment);
  $("#project-form").addEventListener("submit", addProject);
  for (const form of [$("#task-form"), $("#project-form")]) {
    form.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      if (event.target instanceof HTMLTextAreaElement) return;
      if (event.target instanceof Element && event.target.closest(".select, button")) return;
      event.preventDefault();
      if (form.id === "task-form") saveTask(event);
      else addProject(event);
    });
  }
  $("#comment-body").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      addComment();
    }
  });
  $("#comment-list").addEventListener("click", (event) => {
    const modeButton = event.target.closest(".comment-mode");
    if (modeButton) {
      toggleCommentMode(modeButton);
      return;
    }
    const button = event.target.closest(".comment-delete");
    if (button) deleteComment(button.dataset.commentId);
  });
  for (const button of document.querySelectorAll("[data-description-mode]")) {
    button.addEventListener("click", () => setDescriptionMode(button.dataset.descriptionMode));
  }
  $("#task-description").addEventListener("input", autoGrowDescription);
  $("#task-description").addEventListener("paste", (event) =>
    handleScreenshotPaste(event, "description"),
  );
  $("#comment-body").addEventListener("paste", (event) =>
    handleScreenshotPaste(event, "comment"),
  );
  $("#task-project").addEventListener("change", () => {
    if (state.editingTaskId) return;
    state.editingProject = $("#task-project").value || null;
    if (!$("#task-description-preview").hidden) renderDescriptionPreview();
  });
  for (const button of document.querySelectorAll("[data-close-dialog]")) {
    button.addEventListener("click", () => {
      document.getElementById(button.dataset.closeDialog)?.close();
    });
  }
  $("#confirm-ok").addEventListener("click", () => settleConfirm(true));
  $("#confirm-cancel").addEventListener("click", () => settleConfirm(false));
  $("#confirm-close").addEventListener("click", () => settleConfirm(false));
  $("#confirm-dialog").addEventListener("close", () => {
    const resolve = confirmState.resolve;
    if (!resolve) return;
    confirmState.resolve = null;
    resolve(false);
  });
  $("#task-dialog").addEventListener("close", () => {
    releaseAllPendingAssets();
    state.editingTaskId = null;
    state.editingProject = null;
    closeAllSelects();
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
    await refreshProjects();
    await selectAllOrEmpty();
  } catch (error) {
    showToast(error.message || "加载失败", true);
  }
}


setInterval(() => {
  if (
    !state.autoRefresh ||
    document.hidden ||
    state.dragId ||
    !$("#project-menu").hidden ||
    document.querySelector("dialog[open]")
  ) {
    return;
  }
  refreshBoard().catch(() => {
    // A background refresh must never interrupt local editing.
  });
}, AUTO_REFRESH_MS);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.autoRefresh) refreshBoard().catch(() => { });
});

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

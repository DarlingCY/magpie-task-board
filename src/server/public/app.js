const ALL_TASKS = "*";
const STATUS_LABELS = {
  todo: "待办",
  "in-progress": "进行中",
  done: "已完成",
};
const PRIORITY_LABELS = { none: "无", low: "低", medium: "中", high: "高" };

const state = {
  root: "",
  projects: [],
  selected: ALL_TASKS,
  board: null,
  editingTaskId: null,
  editingProject: null,
  dragId: null,
  dragProject: null,
  autoRefresh: true,
  suppressClickUntil: 0,
};

const $ = (selector) => document.querySelector(selector);
const projectQuery = (id) => `?project=${encodeURIComponent(id ?? ".")}`;
const taskProjectId = (task) => task.projectId ?? state.selected;

const TOKEN =
  document.querySelector('meta[name="taskboard-token"]')?.content ?? "";

const toastState = { timer: null };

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


function basename(path) {
  const parts = String(path).split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? "";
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
  state.root = data.root ?? "";
  state.projects = data.projects;
  $("#new-project").disabled = !state.root;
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
  const list = $("#project-list");
  list.replaceChildren();
  if (!state.root) {
    const empty = document.createElement("p");
    empty.className = "project-empty";
    empty.textContent = "请选择工作区文件夹";
    list.append(empty);
    return;
  }
  if (state.projects.length === 0) {
    const empty = document.createElement("p");
    empty.className = "project-empty";
    empty.textContent = "暂无项目";
    list.append(empty);
    return;
  }
  for (const project of state.projects) list.append(createProjectRow(project));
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
  const board = state.board;
  if (!board) return;
  $("#empty-board").hidden = board.exists;
  $("#board").hidden = !board.exists;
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
  const add = document.createElement("button");
  add.type = "button";
  add.className = "icon-btn column-add";
  add.dataset.addStatus = column.status;
  add.title = `添加任务到${title.textContent}`;
  add.setAttribute("aria-label", `添加任务到${title.textContent}`);
  add.textContent = "+";
  header.append(dot, title, count, add);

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
    state.dragProject = projectId;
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
    widget.list.querySelector('.select-option[aria-selected="true"]') ??
    widget.list.querySelector(".select-option");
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
  widget.select.value = option.dataset.value;
  renderSelect(widget);
  closeSelect(widget, true);
}

function focusSelectOption(widget, delta) {
  const options = [...widget.list.querySelectorAll(".select-option")];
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

function renderInlineMarkdown(text) {
  let html = escapeHtml(text);
  html = html.replace(/`([^`\n]+)`/g, (_, code) => `<code>${code}</code>`);
  html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const safe = /^(https?:\/\/|mailto:)/i.test(url) ? url : "#";
    return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  html = html.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  return html;
}

function renderMarkdown(source) {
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
      index += 1;
      const code = [];
      while (index < lines.length && !/^```\s*$/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      const pre = document.createElement("pre");
      const codeEl = document.createElement("code");
      codeEl.textContent = code.join("\n");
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
  return root;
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
  preview.append(renderMarkdown(source));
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
    body.replaceChildren(renderMarkdown(comment.body));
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
  $("#task-status").value = task?.status ?? defaultStatus;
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
    body.append(renderMarkdown(comment.body));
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

function setAutoRefresh(enabled) {
  state.autoRefresh = enabled;
  rememberAutoRefresh(enabled);
  $("#auto-refresh").setAttribute("aria-checked", String(enabled));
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
    await api(
      `/api/tasks/${encodeURIComponent(state.editingTaskId)}/comments${projectQuery(projectId)}`,
      { method: "POST", body: { body } },
    );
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

async function createWorkspaceBoard() {
  const button = $("#create-root-board");
  button.disabled = true;
  try {
    const project = await api("/api/projects", {
      method: "POST",
      body: { name: basename(state.root) || "任务看板", directory: "." },
    });
    await refreshProjects();
    await selectProject(project.id);
    showToast("看板已创建");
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
  const submit = $("#save-workspace");
  submit.disabled = true;
  $("#workspace-error").hidden = true;
  try {
    const data = await api("/api/workspace", { method: "POST", body: { root } });
    state.root = data.root;
    state.projects = data.projects;
    state.selected = ALL_TASKS;
    $("#workspace-dialog").close();
    renderProjectOptions();
    updateAllTasksCount();
    await selectProject(ALL_TASKS);
    showToast(`工作区：${data.root}`);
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
  const submit = $("#save-project");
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
    showToast(`已创建 ${project.name}`);
  } catch (error) {
    const box = $("#project-error");
    box.textContent = error.message;
    box.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

function bindEvents() {
  for (const wrapper of document.querySelectorAll(".select")) setupSelect(wrapper);
  document.addEventListener("pointerdown", (event) => {
    for (const widget of selectWidgets) {
      if (widget.open && !widget.wrapper.contains(event.target)) closeSelect(widget);
    }
  });
  window.addEventListener("resize", closeAllSelects);
  $("#task-dialog .dialog-body").addEventListener("scroll", closeAllSelects);
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      const widget = selectWidgets.find((item) => item.open);
      if (!widget) return;
      event.preventDefault();
      event.stopPropagation();
      closeSelect(widget, true);
    },
    true,
  );
  $("#settings").addEventListener("click", openWorkspaceDialog);
  state.autoRefresh = storedAutoRefresh();
  $("#auto-refresh").setAttribute("aria-checked", String(state.autoRefresh));
  $("#refresh-board").addEventListener("click", () => {
    void refreshNow();
  });
  $("#auto-refresh").addEventListener("click", () => {
    setAutoRefresh(!state.autoRefresh);
  });
  $("#save-workspace").addEventListener("click", saveWorkspace);
  $("#save-project").addEventListener("click", createProject);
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
  $("#workspace-form").addEventListener("submit", saveWorkspace);
  $("#board").addEventListener("click", (event) => {
    const add = event.target.closest("[data-add-status]");
    if (!add) return;
    event.preventDefault();
    openTaskDialog(null, add.dataset.addStatus);
  });
  $("#new-project").addEventListener("click", openProjectDialog);
  $("#create-root-board").addEventListener("click", createWorkspaceBoard);
  $("#task-form").addEventListener("submit", saveTask);
  $("#delete-task").addEventListener("click", deleteCurrentTask);
  $("#add-comment").addEventListener("click", addComment);
  $("#project-form").addEventListener("submit", createProject);
  for (const form of [$("#task-form"), $("#workspace-form"), $("#project-form")]) {
    form.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      if (event.target instanceof HTMLTextAreaElement) return;
      if (event.target instanceof Element && event.target.closest(".select, button")) return;
      event.preventDefault();
      if (form.id === "task-form") saveTask(event);
      else if (form.id === "workspace-form") saveWorkspace(event);
      else createProject(event);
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
    const workspace = await api("/api/workspace");
    state.root = workspace.root ?? "";
    if (!workspace.configured) {
      renderProjectOptions();
      openWorkspaceDialog();
      return;
    }
    await refreshProjects();
    await selectProject(ALL_TASKS);
  } catch (error) {
    showToast("加载失败", true);
    showToast(error.message, true);
  }
}


setInterval(() => {
  if (
    !state.autoRefresh ||
    document.hidden ||
    state.dragId ||
    document.querySelector("dialog[open]")
  ) {
    return;
  }
  refreshBoard().catch(() => {
    // A background refresh must never interrupt local editing.
  });
}, AUTO_REFRESH_MS);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.autoRefresh) {
    refreshBoard().catch(() => {});
  }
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

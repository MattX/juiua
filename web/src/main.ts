import "./style.css";
import { CellView, type CellCallbacks } from "./cell";
import { $, debounce, download, h } from "./dom";
import { highlighter } from "./highlight";
import { InputsPanel } from "./inputs";
import { Kernel } from "./kernel";
import {
  currentNotebookId,
  exportSource,
  importSource,
  loadIndex,
  loadNotebook,
  newId,
  saveNotebook,
  starterNotebook,
  type NotebookData,
} from "./notebook";
import type { FromWorker } from "./protocol";

// --- DOM ------------------------------------------------------------------------
const cellsEl = $("cells");
const titleEl = $<HTMLInputElement>("title");
const selectEl = $<HTMLSelectElement>("nb-select");
const runStateEl = $("run-state");
const runAllBtn = $<HTMLButtonElement>("run-all");
const stopBtn = $<HTMLButtonElement>("stop");
const bannerEl = $("banner");
const kernelInfoEl = $("kernel-info");
const importFile = $<HTMLInputElement>("import-file");
const helpEl = $("help");

// --- State ----------------------------------------------------------------------
let notebookId = newId();
let cells: CellView[] = [];
const sentSrc = new Map<string, string>(); // source each cell was last submitted with
let runActive = false;
let queueTotal = 0;
let queueIndex = 0;
let fatal: string | null = null;

const kernel = new Kernel(onKernelMessage);
const lineComment = () => kernel.info?.lineComment ?? "#";

const inputs = new InputsPanel($("inputs"), () => onFilesEdited());

const scheduleSave = debounce(save, 400);
function save() {
  const nb: NotebookData = {
    id: notebookId,
    title: titleEl.value,
    cells: cells.map((c) => ({ id: c.id, src: c.src })),
    files: inputs.getFiles(),
  };
  saveNotebook(nb);
  refreshSwitcher();
}

// --- Cells ----------------------------------------------------------------------
const callbacks: CellCallbacks = {
  onChange: () => scheduleSave(),
  onRun(cell, advance) {
    runFrom(cell.id);
    if (!advance) return;
    const i = cells.indexOf(cell);
    (cells[i + 1] ?? insertCell(i + 1, "")).focus();
  },
  onAddBelow: (cell) => insertCell(cells.indexOf(cell) + 1, "").focus(),
  onDelete(cell) {
    const i = cells.indexOf(cell);
    cells.splice(i, 1);
    cell.destroy();
    sentSrc.delete(cell.id);
    if (cells.length === 0) insertCell(0, "");
    markStaleFrom(i);
    scheduleSave();
  },
  onMove(cell, dir) {
    const i = cells.indexOf(cell);
    const j = i + dir;
    if (j < 0 || j >= cells.length) return;
    [cells[i], cells[j]] = [cells[j], cells[i]];
    redomCells();
    markStaleFrom(Math.min(i, j));
    scheduleSave();
    cell.focus();
  },
  onNavigate(cell, dir) {
    const target = cells[cells.indexOf(cell) + dir];
    if (!target) return;
    target.focus();
    target.editor.dispatch({ selection: { anchor: dir < 0 ? target.editor.state.doc.length : 0 }, scrollIntoView: true });
  },
};

function makeCell(id: string, src: string): CellView {
  return new CellView(id, src, callbacks, [highlighter((s) => kernel.highlight(s))]);
}

function insertCell(index: number, src: string): CellView {
  const cell = makeCell(newId(), src);
  cells.splice(index, 0, cell);
  redomCells();
  markStaleFrom(index + 1);
  scheduleSave();
  return cell;
}

function redomCells() {
  cellsEl.replaceChildren(...cells.map((c) => c.el));
}

/** Cells at/after `index` are affected by a structural change: show them as modified. */
function markStaleFrom(index: number) {
  for (const c of cells.slice(index)) {
    if (c.ranSrc !== null) {
      c.forceStale = true;
      c.render();
    }
  }
}

// --- Running --------------------------------------------------------------------
function runFrom(formatId?: string) {
  for (const c of cells) sentSrc.set(c.id, c.src);
  runActive = true;
  queueTotal = queueIndex = 0;
  updateRunState();
  kernel.run(
    cells.map((c) => ({ id: c.id, src: c.src })),
    formatId,
  );
}

function onKernelMessage(msg: FromWorker, source: "exec" | "tools") {
  switch (msg.type) {
    case "ready":
      if (source === "exec") {
        runAllBtn.disabled = false;
        if (!fatal) bannerEl.hidden = true;
      }
      kernelInfoEl.textContent = `${msg.info.name} ${msg.info.version}`;
      updateRunState();
      break;
    case "fatal":
      fatal = msg.message;
      bannerEl.hidden = false;
      bannerEl.className = "banner error";
      bannerEl.textContent = `Kernel error: ${msg.message}`;
      break;
    case "formatted": {
      const cell = cells.find((c) => c.id === msg.id);
      // Only apply if the user has not typed since submitting.
      if (cell && cell.src === sentSrc.get(msg.id)) {
        sentSrc.set(msg.id, msg.src);
        cell.setFormatted(msg.src);
      }
      break;
    }
    case "queued": {
      const ids = new Set(msg.ids);
      queueTotal = ids.size;
      queueIndex = 0;
      for (const c of cells) {
        if (ids.has(c.id)) c.setStatus("queued");
        else if (c.status !== "idle") c.setStatus("idle");
      }
      updateRunState();
      break;
    }
    case "started":
      queueIndex++;
      cells.find((c) => c.id === msg.id)?.setStatus("running");
      updateRunState();
      break;
    case "result": {
      const cell = cells.find((c) => c.id === msg.result.id);
      if (cell) {
        cell.setStatus("idle");
        cell.setResult(msg.result, sentSrc.get(cell.id) ?? cell.src);
      }
      break;
    }
    case "idle":
      runActive = false;
      for (const c of cells) c.setStatus("idle");
      updateRunState();
      break;
    case "format":
    case "highlight":
      break;
  }
}

function updateRunState() {
  const ready = kernel.execReady;
  if (!ready && !fatal) runStateEl.textContent = "loading kernel…";
  else if (fatal && !runActive) runStateEl.textContent = "kernel error";
  else if (runActive) runStateEl.textContent = queueTotal ? `running cell ${Math.min(queueIndex, queueTotal)} of ${queueTotal}` : "starting…";
  else runStateEl.textContent = "idle";
  runStateEl.classList.toggle("busy", runActive);
  stopBtn.hidden = !runActive;
  runAllBtn.hidden = runActive;
}

function stop() {
  kernel.restart();
  runActive = false;
  for (const c of cells) {
    if (c.status !== "idle") {
      c.setStatus("idle");
      c.setResult(null, null); // not run: the fresh engine has no cache
    }
  }
  updateRunState();
}

// --- Files ----------------------------------------------------------------------
const syncFiles = debounce(() => {
  const changed = kernel.syncFiles(new Map(inputs.getFiles().map((f) => [f.name, f.contents])));
  if (changed && cells.some((c) => c.ranSrc !== null)) runFrom();
}, 300);

function onFilesEdited() {
  syncFiles();
  scheduleSave();
}

// --- Notebooks ------------------------------------------------------------------
function loadInto(nb: NotebookData) {
  if (runActive) stop();
  for (const c of cells) c.destroy();
  cells = [];
  sentSrc.clear();
  notebookId = nb.id;
  titleEl.value = nb.title;
  document.title = `${nb.title || "Untitled"} – juiua`;
  inputs.setFiles(nb.files);
  kernel.syncFiles(new Map(nb.files.map((f) => [f.name, f.contents])));
  cells = (nb.cells.length ? nb.cells : [{ id: newId(), src: "" }]).map((c) => makeCell(c.id, c.src));
  redomCells();
  save();
}

function refreshSwitcher() {
  const index = loadIndex();
  selectEl.replaceChildren(
    ...index.map((e) => {
      const o = h("option", undefined, { value: e.id }, e.id === notebookId ? titleEl.value || "Untitled" : e.title || "Untitled");
      o.selected = e.id === notebookId;
      return o;
    }),
  );
}

function switchTo(id: string) {
  const nb = loadNotebook(id);
  if (!nb) return;
  save();
  loadInto(nb);
}

titleEl.addEventListener("input", () => {
  document.title = `${titleEl.value || "Untitled"} – juiua`;
  scheduleSave();
});
selectEl.addEventListener("change", () => switchTo(selectEl.value));
$("nb-new").addEventListener("click", () => {
  save();
  loadInto({ ...starterNotebook() });
});

// --- Toolbar --------------------------------------------------------------------
runAllBtn.addEventListener("click", () => runFrom());
stopBtn.addEventListener("click", stop);
$("add-end").addEventListener("click", () => insertCell(cells.length, "").focus());
$("toggle-inputs").addEventListener("click", () => {
  const hidden = document.body.classList.toggle("inputs-hidden");
  try {
    localStorage.setItem("juiua:inputs-hidden", hidden ? "1" : "0");
  } catch {
    /* ignore */
  }
});
try {
  if (localStorage.getItem("juiua:inputs-hidden") === "1") document.body.classList.add("inputs-hidden");
} catch {
  /* ignore */
}

$("export").addEventListener("click", () => {
  const ext = kernel.info?.fileExtension ?? "txt";
  const name = (titleEl.value.trim() || "notebook").replace(/[\\/:*?"<>|]+/g, "_");
  download(`${name}.${ext}`, exportSource(cells.map((c) => c.src), lineComment()));
});
$("import").addEventListener("click", () => importFile.click());
importFile.addEventListener("change", async () => {
  const file = importFile.files?.[0];
  importFile.value = "";
  if (!file) return;
  const srcs = importSource(await file.text(), lineComment());
  save();
  loadInto({
    id: newId(),
    title: file.name.replace(/\.[^.]*$/, ""),
    cells: srcs.map((src) => ({ id: newId(), src })),
    files: [{ name: "input.txt", contents: "" }],
  });
});

// --- Help -----------------------------------------------------------------------
helpEl.append(
  h("h3", undefined, undefined, "How it works"),
  h("p", undefined, undefined, "Cells share named bindings (Name ← value); each cell's leftover stack is its output. Editing a cell re-runs it and everything below."),
  h("table", undefined, undefined,
    ...(
      [
        ["Shift+Enter", "Format, run this cell and below, go to next cell"],
        ["Ctrl/Cmd+Enter", "Run this cell and below, stay"],
        ["Alt+Enter", "Add a cell below"],
        ["Up / Down at edge", "Move to previous / next cell"],
      ] as const
    ).map(([k, v]) => h("tr", undefined, undefined, h("td", undefined, undefined, h("kbd", undefined, undefined, k)), h("td", undefined, undefined, v))),
  ),
  h("p", "hint", undefined, "Exported files separate cells with a line containing only the line comment + \" %%\"."),
);
$("help-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  helpEl.hidden = !helpEl.hidden;
});
document.addEventListener("click", (e) => {
  if (!helpEl.hidden && !helpEl.contains(e.target as Node)) helpEl.hidden = true;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") helpEl.hidden = true;
});

// --- Boot -----------------------------------------------------------------------
bannerEl.hidden = false;
bannerEl.className = "banner";
bannerEl.textContent = "Loading kernel…";
updateRunState();
{
  const id = currentNotebookId();
  loadInto((id && loadNotebook(id)) || starterNotebook());
}

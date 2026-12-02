// Notebook data model, persistence (localStorage) and import/export.

export interface StoredCell {
  id: string;
  src: string;
}
export interface VFile {
  name: string;
  contents: string;
}
export interface NotebookData {
  id: string;
  title: string;
  cells: StoredCell[];
  files: VFile[];
}

export const newId = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);

// --- Starter content (the only language-specific part) -----------------------
export function starterNotebook(): NotebookData {
  return {
    id: newId(),
    title: "Untitled notebook",
    cells: [
      { id: newId(), src: '# Read the puzzle input (edit it in the Inputs panel)\nInput ← &fras "input.txt"' },
      { id: newId(), src: "Lines ← ⊜□⊸≠@\\n Input\nLines" },
      { id: newId(), src: "⧻Lines" },
    ],
    files: [{ name: "input.txt", contents: "1 2 3\n4 5 6\n" }],
  };
}

// --- Persistence --------------------------------------------------------------
const INDEX_KEY = "juiua:index";
const CURRENT_KEY = "juiua:current";
const nbKey = (id: string) => `juiua:nb:${id}`;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable or full: ignore */
  }
}

export interface IndexEntry {
  id: string;
  title: string;
}

export function loadIndex(): IndexEntry[] {
  try {
    const v = JSON.parse(read(INDEX_KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function loadNotebook(id: string): NotebookData | null {
  try {
    const v = JSON.parse(read(nbKey(id)) ?? "null");
    if (v && typeof v.id === "string" && Array.isArray(v.cells) && Array.isArray(v.files)) return v;
  } catch {
    /* fallthrough */
  }
  return null;
}

export function saveNotebook(nb: NotebookData) {
  write(nbKey(nb.id), JSON.stringify(nb));
  const index = loadIndex().filter((e) => e.id !== nb.id);
  index.push({ id: nb.id, title: nb.title });
  write(INDEX_KEY, JSON.stringify(index));
  write(CURRENT_KEY, nb.id);
}

export function currentNotebookId(): string | null {
  return read(CURRENT_KEY);
}

// --- Import / export ----------------------------------------------------------
const separator = (lineComment: string) => `${lineComment} %%`;

export function exportSource(cells: string[], lineComment: string): string {
  return cells.join(`\n${separator(lineComment)}\n`);
}

export function importSource(text: string, lineComment: string): string[] {
  const sep = separator(lineComment);
  const cells: string[][] = [[]];
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.trim() === sep) cells.push([]);
    else cells[cells.length - 1].push(line);
  }
  return cells.map((c) => c.join("\n"));
}

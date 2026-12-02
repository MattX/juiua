// Panel listing the notebook's virtual input files.
import { h } from "./dom";
import type { VFile } from "./notebook";

export class InputsPanel {
  private files: VFile[] = [];
  private list = h("div", "files");

  constructor(
    readonly el: HTMLElement,
    private onChange: (files: VFile[]) => void,
  ) {
    const add = h("button", undefined, undefined, "+ Add file");
    add.addEventListener("click", () => {
      const name = prompt("File name", this.uniqueName("input.txt"))?.trim();
      if (name) this.put(name, "");
    });
    el.append(
      h("div", "panel-head", undefined, h("strong", undefined, undefined, "Inputs"), add),
      h("p", "hint", undefined, "Virtual files readable by your program, e.g. by name from a cell. Paste text or drop a file here."),
      this.list,
    );
    el.addEventListener("dragover", (e) => {
      e.preventDefault();
      el.classList.add("drop");
    });
    el.addEventListener("dragleave", () => el.classList.remove("drop"));
    el.addEventListener("drop", async (e) => {
      e.preventDefault();
      el.classList.remove("drop");
      for (const f of Array.from(e.dataTransfer?.files ?? [])) this.put(f.name, await f.text());
    });
  }

  setFiles(files: VFile[]) {
    this.files = files.map((f) => ({ ...f }));
    this.renderList();
  }

  getFiles(): VFile[] {
    return this.files.map((f) => ({ ...f }));
  }

  private uniqueName(base: string): string {
    let name = base;
    for (let i = 2; this.files.some((f) => f.name === name); i++) name = base.replace(/(\.[^.]*)?$/, `-${i}$1`);
    return name;
  }

  private put(name: string, contents: string) {
    const existing = this.files.find((f) => f.name === name);
    if (existing) existing.contents = contents;
    else this.files.push({ name, contents });
    this.renderList();
    this.onChange(this.getFiles());
  }

  private renderList() {
    this.list.replaceChildren(
      ...this.files.map((f) => {
        const name = h("input", "file-name", { type: "text", value: f.name, spellcheck: "false", "aria-label": "File name" });
        name.addEventListener("change", () => {
          const n = name.value.trim();
          if (!n || (n !== f.name && this.files.some((o) => o.name === n))) name.value = f.name;
          else {
            f.name = n;
            this.onChange(this.getFiles());
          }
        });
        const size = h("span", "file-size", undefined, fmtSize(f.contents));
        const del = h("button", "icon", { title: "Delete file", "aria-label": "Delete file" }, "✕");
        del.addEventListener("click", () => {
          this.files = this.files.filter((o) => o !== f);
          this.renderList();
          this.onChange(this.getFiles());
        });
        const ta = h("textarea", "file-text", { rows: "6", spellcheck: "false", wrap: "off", "aria-label": `Contents of ${f.name}` });
        ta.value = f.contents;
        ta.addEventListener("input", () => {
          f.contents = ta.value;
          size.textContent = fmtSize(f.contents);
          this.onChange(this.getFiles());
        });
        return h("div", "file", undefined, h("div", "file-row", undefined, name, size, del), ta);
      }),
    );
  }
}

const fmtSize = (s: string) => {
  const n = new Blob([s]).size;
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
};

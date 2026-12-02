// A single notebook cell: CodeMirror editor + rendered outputs.
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { h } from "./dom";
import { showDiagnostics } from "./highlight";
import type { CellResult, Output } from "./protocol";

export type CellStatus = "idle" | "queued" | "running";

export interface CellCallbacks {
  onChange(cell: CellView): void;
  onRun(cell: CellView, advance: boolean): void;
  onAddBelow(cell: CellView): void;
  onDelete(cell: CellView): void;
  onMove(cell: CellView, dir: -1 | 1): void;
  onNavigate(cell: CellView, dir: -1 | 1): void;
}

export class CellView {
  readonly el: HTMLElement;
  readonly editor: EditorView;
  result: CellResult | null = null;
  /** Source this cell's current result was produced from (null: never run) */
  ranSrc: string | null = null;
  /** Set when something above changed structurally (cell added/removed/moved) */
  forceStale = false;
  status: CellStatus = "idle";

  private outputsEl = h("div", "outputs");
  private diagsEl = h("div", "diags");
  private metaEl = h("div", "meta");
  private runStart = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    readonly id: string,
    src: string,
    cb: CellCallbacks,
    extensions: Extension[],
  ) {
    const btn = (label: string, title: string, fn: () => void) => {
      const b = h("button", "icon", { title, "aria-label": title, tabindex: "-1" }, label);
      b.addEventListener("click", fn);
      return b;
    };
    const tools = h(
      "div",
      "cell-tools",
      undefined,
      btn("▶", "Run this cell and below (Shift+Enter)", () => cb.onRun(this, false)),
      btn("↑", "Move up", () => cb.onMove(this, -1)),
      btn("↓", "Move down", () => cb.onMove(this, 1)),
      btn("+", "Add cell below (Alt+Enter)", () => cb.onAddBelow(this)),
      btn("✕", "Delete cell", () => cb.onDelete(this)),
    );
    const editorHost = h("div", "editor");
    this.el = h("section", "cell", undefined, tools, editorHost, this.outputsEl, this.diagsEl, this.metaEl);

    const edgeNav = (dir: -1 | 1) => (v: EditorView) => {
      const sel = v.state.selection.main;
      if (!sel.empty) return false;
      const line = v.state.doc.lineAt(sel.head);
      const edge = dir < 0 ? line.number === 1 : line.number === v.state.doc.lines;
      if (!edge) return false;
      cb.onNavigate(this, dir);
      return true;
    };
    this.editor = new EditorView({
      parent: editorHost,
      doc: src,
      extensions: [
        Prec.highest(
          keymap.of([
            { key: "Shift-Enter", run: () => (cb.onRun(this, true), true) },
            { key: "Mod-Enter", run: () => (cb.onRun(this, false), true) },
            { key: "Alt-Enter", run: () => (cb.onAddBelow(this), true) },
            { key: "ArrowUp", run: edgeNav(-1) },
            { key: "ArrowDown", run: edgeNav(1) },
          ]),
        ),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            this.render();
            cb.onChange(this);
          }
        }),
        ...extensions,
      ],
    });
    this.render();
  }

  get src(): string {
    return this.editor.state.doc.toString();
  }

  get dirty(): boolean {
    return this.forceStale || (this.ranSrc !== null && this.ranSrc !== this.src);
  }

  focus(atEnd = false) {
    this.editor.focus();
    if (atEnd) this.editor.dispatch({ selection: { anchor: this.editor.state.doc.length } });
  }

  destroy() {
    clearInterval(this.timer);
    this.editor.destroy();
    this.el.remove();
  }

  /** Replace the document with a formatted version, keeping the cursor roughly in place. */
  setFormatted(src: string) {
    const old = this.editor.state.doc;
    if (old.toString() === src) return;
    const head = this.editor.state.selection.main.head;
    let anchor: number;
    if (head >= old.length) anchor = src.length;
    else {
      const line = old.lineAt(head);
      const lines = src.split("\n");
      const n = Math.min(line.number, lines.length) - 1;
      const col = Math.min(head - line.from, lines[n].length);
      anchor = lines.slice(0, n).reduce((a, l) => a + l.length + 1, 0) + col;
    }
    this.editor.dispatch({ changes: { from: 0, to: old.length, insert: src }, selection: { anchor } });
  }

  setStatus(status: CellStatus) {
    if (status === this.status) return;
    this.status = status;
    clearInterval(this.timer);
    if (status === "running") {
      this.runStart = performance.now();
      this.timer = setInterval(() => this.renderMeta(), 100);
    }
    this.render();
  }

  setResult(result: CellResult | null, ranSrc: string | null) {
    this.result = result;
    this.ranSrc = ranSrc;
    this.forceStale = false;
    this.outputsEl.replaceChildren(...(result?.outputs.map(renderOutput) ?? []));
    this.diagsEl.replaceChildren(
      ...(result?.diagnostics.map((d) => h("pre", `diag ${d.severity}`, undefined, d.message)) ?? []),
    );
    showDiagnostics(this.editor, ranSrc === this.src && result ? result.diagnostics : []);
    this.render();
  }

  /** Re-evaluate classes and the meta line after any state change. */
  render() {
    const cl = this.el.classList;
    cl.toggle("modified", this.dirty);
    cl.toggle("queued", this.status === "queued");
    cl.toggle("running", this.status === "running");
    cl.toggle("failed", !!this.result && !this.result.ok && !this.dirty);
    cl.toggle("never-run", this.ranSrc === null);
    this.renderMeta();
  }

  private renderMeta() {
    const parts: string[] = [];
    if (this.status === "running") parts.push(`running ${((performance.now() - this.runStart) / 1000).toFixed(1)}s`);
    else if (this.status === "queued") parts.push("queued");
    else if (this.ranSrc === null) parts.push("not run");
    else if (this.result) parts.push(formatMs(this.result.timeMs));
    if (this.dirty && this.status === "idle" && this.ranSrc !== null) parts.push("modified");
    this.metaEl.textContent = parts.join(" · ");
  }
}

const formatMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);

function renderOutput(o: Output): HTMLElement {
  switch (o.kind) {
    case "value":
      return h("pre", "out out-value", undefined, o.text);
    case "stdout":
      return h("pre", "out out-stdout", undefined, o.text);
    case "svg":
      return h("img", "out out-media", {
        src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(o.svg)}`,
        alt: "svg output",
      });
    case "media": {
      const src = `data:${o.mime};base64,${o.data}`;
      let el: HTMLElement;
      if (o.mime.startsWith("audio/")) {
        el = h("audio", "out-media", { src, controls: "" });
      } else if (o.mime.startsWith("image/")) {
        el = h("img", "out-media", { src, alt: o.label ?? "image output" });
      } else {
        el = h("pre", "out out-stdout", undefined, `[${o.mime}, ${o.data.length} base64 chars]`);
      }
      return h("div", "out out-mediabox", undefined, el, o.label ? h("div", "label", undefined, o.label) : null);
    }
  }
}

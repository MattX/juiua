// CodeMirror extension: kernel-provided syntax tokens + diagnostic underlines.
import { type Extension, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin } from "@codemirror/view";
import type { Diagnostic, Token } from "./protocol";

const setTokens = StateEffect.define<Token[]>();
const setDiagnostics = StateEffect.define<Diagnostic[]>();

const tokenField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setTokens)) continue;
      const len = tr.state.doc.length;
      const ranges = e.value
        .filter((t) => t.from < t.to && t.to <= len && /^[\w-]+$/.test(t.kind))
        .sort((a, b) => a.from - b.from || a.to - b.to)
        .map((t) => Decoration.mark({ class: `tok-${t.kind}` }).range(t.from, t.to));
      deco = Decoration.set(ranges, true);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const diagField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    if (tr.docChanged) return Decoration.none; // cleared when the cell is edited
    for (const e of tr.effects) {
      if (!e.is(setDiagnostics)) continue;
      const len = tr.state.doc.length;
      const ranges = e.value
        .filter((d) => d.range && d.range.from < d.range.to && d.range.to <= len)
        .map((d) =>
          Decoration.mark({
            class: `diag-${d.severity}`,
            attributes: { title: d.message.split("\n")[0] },
          }).range(d.range!.from, d.range!.to),
        )
        .sort((a, b) => a.from - b.from);
      deco = Decoration.set(ranges, true);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export function showDiagnostics(view: EditorView, diagnostics: Diagnostic[]) {
  view.dispatch({ effects: setDiagnostics.of(diagnostics) });
}

/** Request tokens (debounced) whenever the document changes; ignore stale replies. */
export function highlighter(request: (src: string) => Promise<Token[]>, delay = 150): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined;
      seq = 0;
      dead = false;
      constructor(readonly view: EditorView) {
        this.schedule(0);
      }
      update(u: { docChanged: boolean }) {
        if (u.docChanged) this.schedule(delay);
      }
      schedule(ms: number) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.fire(), ms);
      }
      async fire() {
        const src = this.view.state.doc.toString();
        const id = ++this.seq;
        let tokens: Token[];
        try {
          tokens = await request(src);
        } catch {
          return;
        }
        if (this.dead || id !== this.seq || this.view.state.doc.toString() !== src) return;
        this.view.dispatch({ effects: setTokens.of(tokens) });
      }
      destroy() {
        this.dead = true;
        clearTimeout(this.timer);
      }
    },
  );
  return [tokenField, diagField, plugin];
}

# juiua

A small reactive notebook for [Uiua](https://www.uiua.org), running entirely in the browser: Uiua is compiled to WebAssembly and runs in a Web Worker. No server needed — it's a static site.

Built with Advent of Code in mind: paste your puzzle input into the **Inputs** panel and read it with `&fras "input.txt"`.

## How it works

- **Cells share named bindings** (`Name ← value`). The stack does *not* carry over: each cell starts with an empty stack, and whatever it leaves on the stack is its output (bottom of the stack first, like the `uiua` CLI).
- **Reactive, top to bottom.** The engine keeps a snapshot of the interpreter state after each cell. Running re-evaluates only the first changed cell and everything below it; cells above keep their cached state. Changing an input file re-runs everything.
- **Shift+Enter** formats the cell (`rev` → `⇌`, like the Uiua pad) and runs. **Ctrl/Cmd+Enter** runs without moving focus. **Stop** kills the worker (so even an infinite loop can be stopped); the next run starts from scratch.
- A failing cell is rolled back (its bindings aren't defined), and the cells below still run.
- Arrays that look like images/audio are rendered as media, as on the Uiua pad.
- **Export** writes a plain `.ua` file with cells separated by `# %%` lines, so the notebook also runs with the native `uiua` CLI (handy if a puzzle is too slow in wasm). **Import** reads it back. Input files are not exported.
- Notebooks and inputs autosave to `localStorage`.

## Layout

```
crates/
  notebook-core/   Language-agnostic: the `Kernel` trait, output/diagnostic types,
                   and the `Engine` (per-cell snapshot cache, re-run planning). No Uiua here.
  kernel-uiua/     `Kernel` implementation for Uiua: virtual filesystem backend,
                   eval with rollback, rich outputs, formatting, syntax highlighting.
  notebook-wasm/   wasm-bindgen wrapper exposing `Engine` to JS (JSON across the boundary).
web/               Vite + TypeScript + CodeMirror 6 frontend (no framework).
  src/protocol.ts  The UI ⇄ worker ⇄ wasm contract.
  src/worker.ts    Hosts the engine. The UI runs two: one executes cells, one does
                   formatting/highlighting so the editor stays responsive during runs.
scripts/build-wasm.sh
```

### Using another language

Implement `notebook_core::Kernel` (state type that's cheap to clone, `eval`, optionally `format` and `highlight`), then point `notebook-wasm` at it (the `Lang` alias in `crates/notebook-wasm/src/lib.rs`). The frontend only knows the protocol; the Uiua-specific bits there are the starter notebook, the Uiua386 font and the token colors.

## Development

Requirements: Rust with the `wasm32-unknown-unknown` target, the wasm-bindgen CLI **0.2.108** (Uiua pins this exact version), Node 22.

```bash
rustup target add wasm32-unknown-unknown
```

```bash
cargo install wasm-bindgen-cli --version 0.2.108 --locked
```

```bash
./scripts/build-wasm.sh
```

```bash
cd web && npm install && npm run dev
```

Tests (native, no browser needed):

```bash
cargo test -p notebook-core -p kernel-uiua
```

The Uiua version is pinned (`=0.19.1`) in `crates/kernel-uiua/Cargo.toml` since Uiua makes breaking changes between releases; the UI shows it in the header.

### Deploying

`.github/workflows/pages.yml` builds and deploys to GitHub Pages on pushes to `main`. Enable it in the repository settings (Pages → Source: GitHub Actions).

## Notes

- The wasm module is ~16 MB (~4 MB gzipped). Font shaping and xlsx support are disabled to keep it down.
- The Uiua386 font (`web/public/Uiua386.ttf`) comes from the Uiua project.

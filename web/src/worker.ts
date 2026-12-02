// Web Worker hosting the language engine (wasm).
//
// The UI creates two instances of this worker:
//  - an "exec" worker that runs cells (may be busy for a long time, and is
//    terminated + recreated to stop a runaway computation)
//  - a "tools" worker for formatting and highlighting, so the editor stays
//    responsive while cells run.

import init, { Engine } from "./wasm/notebook_wasm.js";
import type { CellInput, FromWorker, ToWorker, WasmEngine } from "./protocol";

const post = (msg: FromWorker) => (self as unknown as Worker).postMessage(msg);

let engine: WasmEngine | null = null;
const queue: ToWorker[] = [];
let running = false;
let pendingRun: { cells: CellInput[]; formatId?: string } | null = null;

const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function boot() {
  try {
    await init();
    engine = new Engine() as unknown as WasmEngine;
    post({ type: "ready", info: JSON.parse(engine.info()) });
    for (const msg of queue.splice(0)) handle(msg);
  } catch (e) {
    post({ type: "fatal", message: String(e) });
  }
}

function handle(msg: ToWorker) {
  if (!engine) {
    queue.push(msg);
    return;
  }
  switch (msg.type) {
    case "setFile":
      engine.set_file(msg.path, msg.contents);
      break;
    case "removeFile":
      engine.remove_file(msg.path);
      break;
    case "format":
      post({ type: "format", reqId: msg.reqId, result: JSON.parse(engine.format(msg.src)) });
      break;
    case "highlight":
      post({ type: "highlight", reqId: msg.reqId, tokens: JSON.parse(engine.highlight(msg.src)) });
      break;
    case "run":
      pendingRun = { cells: msg.cells, formatId: msg.formatId };
      if (!running) void runLoop();
      break;
  }
}

async function runLoop() {
  const e = engine!;
  running = true;
  try {
    while (pendingRun) {
      let { cells, formatId } = pendingRun;
      pendingRun = null;
      if (formatId !== undefined) {
        const cell = cells.find((c) => c.id === formatId);
        if (cell) {
          const res = JSON.parse(e.format(cell.src));
          if (res.ok && res.src !== cell.src) {
            cells = cells.map((c) => (c.id === formatId ? { ...c, src: res.src } : c));
            post({ type: "formatted", id: formatId, src: res.src });
          }
        }
      }
      const ids: string[] = JSON.parse(e.plan(JSON.stringify(cells)));
      post({ type: "queued", ids });
      for (const id of ids) {
        // Let newer messages (a new run, file changes) in between cells.
        await yieldToEventLoop();
        if (pendingRun) break;
        post({ type: "started", id });
        const res = e.run_next();
        if (res === undefined) break;
        post({ type: "result", result: JSON.parse(res) });
      }
    }
  } catch (err) {
    post({ type: "fatal", message: String(err) });
  } finally {
    running = false;
    post({ type: "idle" });
  }
}

self.onmessage = (ev: MessageEvent<ToWorker>) => handle(ev.data);
void boot();

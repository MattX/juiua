// Wraps the two protocol workers: "exec" (runs cells, can be killed) and
// "tools" (highlighting / formatting, always responsive).
import type { CellInput, FromWorker, KernelInfo, Token, ToWorker } from "./protocol";

export type Source = "exec" | "tools";

export class Kernel {
  info: KernelInfo | null = null;
  execReady = false;
  private exec!: Worker;
  private tools: Worker;
  private files = new Map<string, string>();
  private reqId = 0;
  private pending = new Map<number, (tokens: Token[]) => void>();

  constructor(private onMessage: (msg: FromWorker, source: Source) => void) {
    this.tools = this.spawn("tools");
    this.exec = this.spawn("exec");
  }

  private spawn(source: Source): Worker {
    const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (ev: MessageEvent<FromWorker>) => {
      const msg = ev.data;
      if (msg.type === "highlight") {
        this.pending.get(msg.reqId)?.(msg.tokens);
        this.pending.delete(msg.reqId);
        return;
      }
      if (msg.type === "ready") {
        this.info ??= msg.info;
        if (source === "exec") this.execReady = true;
      }
      this.onMessage(msg, source);
    };
    w.onerror = (ev) => this.onMessage({ type: "fatal", message: `Worker error (${source}): ${ev.message || "failed to load"}` }, source);
    return w;
  }

  private post(w: Worker, msg: ToWorker) {
    w.postMessage(msg);
  }

  /** Make the exec worker's virtual files equal `files`. Returns true if anything changed. */
  syncFiles(files: Map<string, string>): boolean {
    let changed = false;
    for (const path of [...this.files.keys()]) {
      if (!files.has(path)) {
        this.files.delete(path);
        this.post(this.exec, { type: "removeFile", path });
        changed = true;
      }
    }
    for (const [path, contents] of files) {
      if (this.files.get(path) !== contents) {
        this.files.set(path, contents);
        this.post(this.exec, { type: "setFile", path, contents });
        changed = true;
      }
    }
    return changed;
  }

  run(cells: CellInput[], formatId?: string) {
    this.post(this.exec, { type: "run", cells, formatId });
  }

  highlight(src: string): Promise<Token[]> {
    const reqId = ++this.reqId;
    return new Promise((resolve) => {
      this.pending.set(reqId, resolve);
      this.post(this.tools, { type: "highlight", reqId, src });
    });
  }

  /** Kill the exec worker (stops a runaway computation) and start a fresh one. */
  restart() {
    this.exec.terminate();
    this.exec = this.spawn("exec");
    for (const [path, contents] of this.files) this.post(this.exec, { type: "setFile", path, contents });
  }
}

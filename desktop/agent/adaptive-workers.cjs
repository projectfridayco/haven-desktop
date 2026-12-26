const os = require("node:os");

function resourceLimits({ cores = os.availableParallelism?.() || os.cpus().length, total = os.totalmem(), free = os.freemem() } = {}) {
  const gib = 1024 ** 3;
  const memory = Math.min(total, free);
  const cpu = Math.max(1, cores - 1);
  const pressure = memory < 1.5 * gib;
  return {
    processing: Math.max(1, Math.min(6, Math.floor(cpu / 2), Math.floor(memory / (1.5 * gib)))),
    decode: Math.max(1, Math.min(3, Math.floor(cpu / 2), Math.floor(memory / (2 * gib)))),
    index: Math.max(1, Math.min(2, Math.floor(cpu / 3), Math.floor(memory / (3 * gib)))),
    upload: pressure ? 1 : Math.max(2, Math.min(6, Math.floor(cpu / 2))),
  };
}

// Re-evaluate limits at admission time. Running work is allowed to finish when limits fall.
class AdaptiveGate {
  constructor(limit, maxQueued = 64) { this.limit = limit; this.maxQueued = maxQueued; this.active = 0; this.waiters = []; }
  run(task) {
    return new Promise((resolve, reject) => {
      if (this.waiters.length >= this.maxQueued) { reject(Object.assign(new Error("Local processing queue is full."), { code: "WORKER_QUEUE_FULL" })); return; }
      this.waiters.push({ task, resolve, reject });
      this.pump();
    });
  }
  pump() {
    while (this.waiters.length && this.active < this.limit()) {
      const { task, resolve, reject } = this.waiters.shift();
      this.active++;
      Promise.resolve().then(task).then(resolve, reject).finally(() => { this.active--; this.pump(); });
    }
  }
}

const decodeGate = new AdaptiveGate(() => resourceLimits().decode, 16);
const indexGate = new AdaptiveGate(() => resourceLimits().index);

async function runAdaptiveBatch(items, task, limit = () => resourceLimits().processing) {
  const gate = new AdaptiveGate(limit, Math.max(1, items.length));
  await Promise.all(items.map((item, index) => gate.run(() => task(item, index))));
}

module.exports = { resourceLimits, AdaptiveGate, decodeGate, indexGate, runAdaptiveBatch };

// Поток для одного клипа: server/smooth.mjs → engine/smooth.mjs. Сообщает прогресс и итог.
import { parentPort, workerData } from "node:worker_threads";
import { smoothVideo } from "./smooth.mjs";

let last = 0;
smoothVideo({
  ...workerData,
  onProgress: (p) => {
    const now = Date.now();
    if (p >= 1 || now - last > 400) {
      last = now;
      parentPort.postMessage({ type: "progress", p });
    }
  },
}).then(
  (result) => parentPort.postMessage({ type: "done", result }),
  (e) => parentPort.postMessage({ type: "error", error: String(e?.message ?? e) }),
);

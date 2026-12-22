// Плавные версии клипов: каждое видео один раз «достраивается» до 120 кадров/с (engine/smooth.mjs),
// и окно играет и рендерит уже его — любое замедление остаётся плавным. По одному клипу за раз,
// в отдельном потоке (worker), чтобы окно и рендер не подвисали. API как в студии (smooth.mjs).
import { Worker } from "node:worker_threads";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { smoothVideo } from "../engine/smooth.mjs";

const VER = "s2"; // номер версии алгоритма: при смене старые файлы пересоздаются (s1 — студия на Python)
const OUT_FPS = 120;
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "engine", "smooth-worker.mjs");

// Один клип в отдельном потоке; если поток не завёлся (бывает внутри собранного приложения) — здесь же
const runOne = (job, onProgress) =>
  new Promise((resolve, reject) => {
    let started = false;
    let w;
    try {
      w = new Worker(WORKER, { workerData: job });
    } catch (e) {
      console.error("smooth: поток не запустился, считаю здесь:", e?.message);
      return smoothVideo({ ...job, onProgress }).then(resolve, reject);
    }
    w.on("message", (m) => {
      started = true;
      if (m.type === "progress") onProgress(m.p);
      else if (m.type === "done") resolve(m.result);
      else if (m.type === "error") reject(new Error(m.error));
    });
    w.on("error", (e) => {
      if (!started) {
        console.error("smooth: поток упал на старте, считаю здесь:", e?.message);
        smoothVideo({ ...job, onProgress }).then(resolve, reject);
      } else reject(e);
    });
    w.on("exit", (code) => code !== 0 && reject(new Error(`поток вышел с кодом ${code}`)));
  });

export const createSmoother = ({ MEDIA, ffmpeg, ffprobe, env, cvFile }) => {
  const dir = path.join(MEDIA, "smooth");
  fs.mkdirSync(dir, { recursive: true });
  const state = new Map(); // имя файла -> { status, progress, error, same }
  const queue = [];
  let busy = false;

  const nameOf = (url) => {
    try {
      return path.basename(decodeURIComponent(String(url).split("?")[0]));
    } catch {
      return null;
    }
  };
  const outFile = (name) => `${path.basename(name, path.extname(name))}.${VER}.mp4`;
  const outUrl = (name) => `/media/smooth/${encodeURIComponent(outFile(name))}`;

  const pump = () => {
    if (busy || !queue.length) return;
    const name = queue.shift();
    const st = state.get(name);
    const dst = path.join(dir, outFile(name));
    const tmp = path.join(dir, `.tmp-${outFile(name)}`);
    st.status = "working";
    busy = true;
    const t0 = Date.now();
    runOne({ src: path.join(MEDIA, name), dst: tmp, ffmpeg, ffprobe, env, cvFile, outFps: OUT_FPS }, (p) => (st.progress = p))
      .then((r) => {
        if (r === "skip") st.same = true; // и так достаточно кадров — играем оригинал
        else fs.renameSync(tmp, dst);
        st.status = "ready";
        st.progress = 1;
        console.log(`smooth: ${name} за ${Math.round((Date.now() - t0) / 1000)} с${r === "skip" ? " (не нужно)" : ""}`);
      })
      .catch((e) => {
        st.status = "error";
        st.error = String(e?.message ?? e).slice(-300);
        console.error("smooth failed", name, st.error);
        fs.rmSync(tmp, { force: true });
      })
      .finally(() => {
        busy = false;
        pump();
      });
  };

  // urls — адреса клипов; ставим в очередь недостающие и отвечаем состоянием каждого
  const request = (urls) => {
    const out = {};
    for (const url of urls) {
      const name = nameOf(url);
      if (!name || !/\.(mp4|mov|m4v|webm)$/i.test(name) || !fs.existsSync(path.join(MEDIA, name))) continue;
      let st = state.get(name);
      if (!st) {
        if (fs.existsSync(path.join(dir, outFile(name)))) st = { status: "ready", progress: 1 };
        else {
          st = { status: "queued", progress: 0 };
          queue.push(name);
        }
        state.set(name, st);
        pump();
      }
      out[url] = {
        status: st.status,
        progress: st.progress,
        smooth: st.status === "ready" ? (st.same ? url : outUrl(name)) : null,
      };
    }
    return out;
  };

  return { request };
};

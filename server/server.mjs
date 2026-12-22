// Сервер приложения «Udie Studio»: окно, загрузка файлов, плавные версии клипов и рендер в mp4.
// Это урезанный server.mjs студии: без танцев с TikTok, помощника и Claude. Плавное замедление
// (досчитывание кадров до 120/с) — engine/smooth.mjs на opencv.js, без Python.
//
// Запускается из Electron (electron/main.mjs) отдельным процессом. Папки — из переменных среды:
//   UDIE_DATA — данные пользователя (файлы, плавные версии), UDIE_OUT — куда класть готовые ролики,
//   UDIE_RES  — ресурсы приложения (ui, remotion-bundle, chrome).
// Без них (разработка: `npm run dev`) всё берётся из папки проекта.
import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { renderMedia, selectComposition } from "@remotion/renderer";
import { createSmoother } from "./smooth.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV = !process.env.UDIE_RES;
const RES = process.env.UDIE_RES || ROOT;
const DATA = process.env.UDIE_DATA || path.join(ROOT, ".data");
const MEDIA = path.join(DATA, "media");
const CACHE = path.join(DATA, ".cache");
for (const d of [MEDIA, CACHE]) fs.mkdirSync(d, { recursive: true });
// Папка для роликов (Фильмы/Udie). Если туда нельзя писать (защита папок, iCloud) —
// кладём в данные приложения, а не падаем
const OUT = (() => {
  const want = process.env.UDIE_OUT || path.join(DATA, "out");
  try {
    fs.mkdirSync(want, { recursive: true });
    fs.accessSync(want, fs.constants.W_OK);
    return want;
  } catch (e) {
    console.error(`нельзя писать в ${want}: ${e.message} — ролики будут в папке приложения`);
    const alt = path.join(DATA, "out");
    fs.mkdirSync(alt, { recursive: true });
    return alt;
  }
})();
// Неожиданная ошибка в фоне не должна ронять всё приложение: пишем в журнал и работаем дальше
process.on("uncaughtException", (e) => console.error("ошибка:", e?.stack ?? e));
process.on("unhandledRejection", (e) => console.error("ошибка (promise):", e?.stack ?? e));
const EXE = process.platform === "win32" ? ".exe" : "";

// ---- Программы внутри приложения ----
// ffmpeg и компоновщик Remotion лежат в пакете @remotion/compositor-<система>; в собранном
// приложении он распакован рядом с app.asar (app.asar.unpacked)
const require = createRequire(import.meta.url);
const COMPOSITOR = (() => {
  const plat = {
    "win32-x64": "win32-x64-msvc",
    "darwin-arm64": "darwin-arm64",
    "darwin-x64": "darwin-x64",
    "linux-x64": "linux-x64-gnu",
    "linux-arm64": "linux-arm64-gnu",
  }[`${process.platform}-${process.arch}`];
  try {
    const dir = path.dirname(require.resolve(`@remotion/compositor-${plat}/package.json`));
    return dir.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  } catch {
    return null;
  }
})();
const FFMPEG = COMPOSITOR ? path.join(COMPOSITOR, `ffmpeg${EXE}`) : "ffmpeg";
const FFPROBE = COMPOSITOR ? path.join(COMPOSITOR, `ffprobe${EXE}`) : "ffprobe";
// браузер для рендера (Chrome Headless Shell) — кладём в приложение при сборке (scripts/fetch-chrome.mjs)
const CHROME = (() => {
  const dir = path.join(RES, DEV ? "vendor/chrome" : "chrome");
  if (!fs.existsSync(dir)) return null;
  const find = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(p, { throwIfNoEntry: false })?.isDirectory())) {
        const r = find(p);
        if (r) return r;
      } else if (e.name === `chrome-headless-shell${EXE}`) return p;
    }
    return null;
  };
  return find(dir);
})();
// ffmpeg на Маке/Linux ищет свои библиотеки рядом
const ffEnv = COMPOSITOR
  ? { ...process.env, DYLD_LIBRARY_PATH: COMPOSITOR, LD_LIBRARY_PATH: [COMPOSITOR, process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) }
  : process.env;
process.env.LD_LIBRARY_PATH = ffEnv.LD_LIBRARY_PATH ?? process.env.LD_LIBRARY_PATH;
process.env.DYLD_LIBRARY_PATH = ffEnv.DYLD_LIBRARY_PATH ?? process.env.DYLD_LIBRARY_PATH;

// Рендеры по одному: два сразу только мешают друг другу
const renderQueue = (() => {
  let tail = Promise.resolve();
  let waiting = 0;
  return (job, fn) => {
    waiting++;
    const run = tail.then(async () => {
      waiting--;
      return fn();
    });
    tail = run.catch(() => {});
    return run;
  };
})();

// Сообщение окну приложения (Electron): открыть папку и т.п. Без Electron — сами.
const tellApp = (msg) => {
  if (process.parentPort) process.parentPort.postMessage(msg);
  else if (msg.type === "open") execFile(process.platform === "win32" ? "explorer" : process.platform === "darwin" ? "open" : "xdg-open", [msg.path]);
};

const app = express();
app.use(express.json({ limit: "5mb" }));
// Рендер открывает файлы с другого адреса — разрешаем (сервер слушает только этот компьютер)
app.use(
  "/media",
  (_req, res, next) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
    next();
  },
  express.static(MEDIA),
);
app.use("/out", express.static(OUT));

const upload = multer({
  storage: multer.diskStorage({
    destination: MEDIA,
    filename: (_req, file, cb) => {
      // Имена с кириллицей приходят в latin1 — переводим обратно
      const original = Buffer.from(file.originalname, "latin1").toString("utf8");
      const ext = path.extname(original).toLowerCase();
      const base = path
        .basename(original, path.extname(original))
        .replace(/[^\p{L}\p{N}_-]+/gu, "_")
        .slice(0, 60);
      cb(null, `${Date.now()}-${base || "file"}${ext}`);
    },
  }),
  limits: { fileSize: 4 * 1024 ** 3 },
});
app.post("/api/upload", upload.single("file"), (req, res) => {
  res.json({ url: `/media/${encodeURIComponent(req.file.filename)}` });
});

// Плавные версии клипов (достроенные кадры): окно присылает адреса клипов и узнаёт состояние
const UI_DIR = path.join(RES, DEV ? "app/public" : "ui");
const smoother = createSmoother({
  MEDIA,
  ffmpeg: FFMPEG,
  ffprobe: FFPROBE,
  env: ffEnv,
  cvFile: path.join(UI_DIR, "models", "opencv.js"),
});
app.post("/api/smooth", (req, res) => {
  const urls = Array.isArray(req.body?.urls) ? req.body.urls.map(String).slice(0, 200) : [];
  res.json(smoother.request(urls));
});

// ---- Рендер ----
// Ролик собран заранее (npm run build:remotion → remotion-bundle); в разработке собираем сами
const BUNDLE = path.join(RES, DEV ? "dist/remotion-bundle" : "remotion-bundle");
let bundlePromise = null;
const getBundle = () =>
  (bundlePromise ??= (async () => {
    if (fs.existsSync(path.join(BUNDLE, "index.html"))) return BUNDLE;
    const { bundle } = await import("@remotion/bundler");
    return bundle({ entryPoint: path.join(ROOT, "remotion/index.ts") });
  })().catch((e) => {
    bundlePromise = null;
    throw e;
  }));

const jobs = new Map();
let PORT = 0;
const renderOpts = () => ({
  ...(CHROME ? { browserExecutable: CHROME } : {}),
  ...(COMPOSITOR && !DEV ? { binariesDirectory: COMPOSITOR } : {}),
});

app.post("/api/render", (req, res) => {
  const id = Date.now().toString(36);
  const props = req.body.props ?? req.body;
  const o = req.body.options ?? {};
  const RES_ = [720, 1080, 1440, 2160];
  const FPSES = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
  const opts = {
    resolution: RES_.includes(o.resolution) ? o.resolution : 1080,
    codec: o.codec === "h265" ? "h265" : "h264",
    fps: FPSES.includes(o.fps) ? o.fps : 30,
    kbps: o.bitrateMode === "custom" && Number(o.bitrateKbps) >= 500 ? Math.min(200000, Math.round(Number(o.bitrateKbps))) : null,
  };
  const origin = `http://127.0.0.1:${PORT}`;
  const abs = (u) => (u && u.startsWith("/") ? origin + u : u);
  const inputProps = {
    ...props,
    fps: opts.fps,
    audioSrc: abs(props.audioSrc),
    segments: (props.segments ?? []).map((s) => ({ ...s, src: abs(s.src) })),
    plate: props.plate ? { ...props.plate, cover: abs(props.plate.cover) } : null,
    lyrics: props.lyrics
      ? { ...props.lyrics, pics: (props.lyrics.pics ?? []).map((p) => ({ ...p, src: abs(p.src), cut: p.cut ? abs(p.cut) : p.cut })) }
      : props.lyrics,
  };
  const d = new Date();
  const two = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`;
  const file = `Udie-${stamp}.mp4`;
  const job = { status: "Готовлю…", progress: 0, url: null, error: null };
  jobs.set(id, job);

  renderQueue(job, async () => {
    job.status = "Готовлю…";
    const serveUrl = await getBundle();
    // «Мокрое стекло» рисуется видеокартой (WebGL) — без этого флага браузер рендера её не даёт
    const chromiumOptions = props.lyrics?.glass ? { gl: "angle" } : {};
    const composition = await selectComposition({ serveUrl, id: "BeatVideo", inputProps, chromiumOptions, ...renderOpts() });
    job.status = "Рендерю…";
    await renderMedia({
      composition,
      serveUrl,
      codec: opts.codec,
      scale: opts.resolution / 1080,
      ...(opts.kbps
        ? { videoBitrate: `${opts.kbps}k`, encodingMaxRate: `${Math.round(opts.kbps * 0.94)}k`, encodingBufferSize: `${opts.kbps * 2}k` }
        : {}),
      outputLocation: path.join(OUT, file),
      inputProps,
      chromiumOptions,
      ...renderOpts(),
      onProgress: ({ progress }) => {
        job.progress = progress;
      },
    });
    // HEVC в mp4: метка hvc1, без неё QuickTime/Safari и часть телефонов не играют файл
    if (opts.codec === "h265") {
      // (ffmpeg в пакете Remotion урезан и может не уметь mp4 на выход — тогда оставляем как есть)
      job.status = "Доделываю файл…";
      const tmp = path.join(OUT, `.tmp-${file}`);
      const ok = await new Promise((resolve) =>
        execFile(
          FFMPEG,
          ["-v", "error", "-i", path.join(OUT, file), "-c", "copy", "-tag:v", "hvc1", "-movflags", "+faststart", "-f", "mp4", "-y", tmp],
          { env: ffEnv, windowsHide: true },
          (err) => resolve(!err),
        ),
      );
      if (ok) fs.renameSync(tmp, path.join(OUT, file));
      else fs.rmSync(tmp, { force: true });
    }
    job.status = "Готово";
    job.progress = 1;
    job.url = `/out/${file}`;
    job.file = path.join(OUT, file);
  }).catch((e) => {
    console.error(e);
    job.status = "Ошибка";
    job.error = String(e?.message ?? e).slice(0, 600);
  });

  res.json({ id });
});

app.get("/api/render/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Нет такой задачи" });
  res.json(job);
});

app.post("/api/open-out", (req, res) => {
  tellApp({ type: "open", path: OUT, file: req.body?.file ? path.join(OUT, path.basename(String(req.body.file))) : null });
  res.json({ ok: true });
});
// Вход по коду и сайт — только у «Титров»; окно спрашивает, нужен ли вход
app.get("/api/me", (_req, res) => res.json({ web: false, ok: true }));
app.get("/api/app-info", (_req, res) => res.json({ out: OUT, web: false, platform: process.platform, version: process.env.UDIE_VERSION || "dev" }));

// ---- Окно ----
if (DEV && !fs.existsSync(path.join(RES, "dist/ui/index.html"))) {
  const { createServer: createVite } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const vite = await createVite({
    root: path.join(ROOT, "app"),
    configFile: false,
    plugins: [react()],
    server: { middlewareMode: true, fs: { allow: [ROOT] } },
    appType: "spa",
  });
  app.use(vite.middlewares);
} else {
  const UI = path.join(RES, DEV ? "dist/ui" : "ui");
  app.use(express.static(UI));
  app.use((req, res, next) => (req.method === "GET" && !req.path.startsWith("/api/") ? res.sendFile(path.join(UI, "index.html")) : next()));
}

const server = app.listen(Number(process.env.PORT) || 0, process.env.HOST || "127.0.0.1", () => {
  PORT = server.address().port;
  console.log(`Udie Studio: http://127.0.0.1:${PORT}`);
  console.log(`ffmpeg: ${FFMPEG}\nchrome: ${CHROME ?? "(Remotion скачает сам)"}\nданные: ${DATA}\nролики: ${OUT}\nядер: ${os.cpus().length}`);
  process.parentPort?.postMessage({ type: "ready", port: PORT });
});

// Плавное замедление без Python: видео «достраивается» до 120 кадров/с по оптическому потоку.
// Порт tools/smooth.py из студии (там OpenCV DIS на Python). Здесь — тот же OpenCV, но сборка
// для браузера (opencv.js, WebAssembly) прямо в Node, и поток Фарнебека: в opencv.js нет DIS.
// Кадры читаем встроенным ffmpeg из Remotion (сырые RGBA через трубу), а отдаём ему обратно PNG:
// сырые кадры на вход через трубу этот ffmpeg не берёт (нет нужного разборщика), PNG — берёт.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import sharp from "sharp";

const FLOW_SIDE = 480; // поток считаем на уменьшенной копии — быстрее и ровнее

let cvPromise = null;
// opencv.js — файл «для браузера и Node» (UMD); в пакете с "type": "module" его не подключить
// через require — запускаем текст сами с поддельным module
export const loadCv = (file) =>
  (cvPromise ??= new Promise((resolve, reject) => {
    const src = fs.readFileSync(file, "utf8");
    const m = { exports: {} };
    // eslint-disable-next-line no-new-func
    new Function("module", "exports", "require", "__dirname", "__filename", src)(m, m.exports, createRequire(file), path.dirname(file), file);
    const cv = m.exports;
    const done = (c) => {
      // у готового объекта есть then (обещание) — убираем, иначе resolve будет ждать его вечно
      if (c && typeof c.then === "function") delete c.then;
      resolve(c);
    };
    if (cv && typeof cv.then === "function") cv.then(done, reject);
    else if (cv.Mat) done(cv);
    else cv.onRuntimeInitialized = () => done(cv);
  }));

const run = (cmd, args, env) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { env, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (e, out, err) => (e ? reject(new Error(err || e.message)) : resolve(out))),
  );

// размер (с учётом поворота у видео с телефона), частота кадров, число кадров
export const probe = async (ffprobe, src, env) => {
  const j = JSON.parse(await run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", src], env));
  const s = j.streams?.[0];
  if (!s) throw new Error("в файле нет видео");
  const [n, d] = String(s.avg_frame_rate || s.r_frame_rate || "30/1").split("/").map(Number);
  const fps = d ? n / d : n || 30;
  let rot = Number(s.tags?.rotate ?? 0);
  for (const sd of s.side_data_list ?? []) if (sd.rotation !== undefined) rot = Number(sd.rotation);
  const turn = Math.abs(Math.round(rot / 90)) % 2 === 1;
  const w = turn ? s.height : s.width;
  const h = turn ? s.width : s.height;
  const dur = Number(s.duration) || Number(j.format?.duration) || 0;
  const frames = Number(s.nb_frames) || Math.round(dur * fps) || 0;
  return { w: w - (w % 2), h: h - (h % 2), fps, frames };
};

// Читает кадры из ffmpeg по одному (ровно w*h*4 байт каждый)
const frameReader = (stream, size) => {
  let chunks = [];
  let have = 0;
  let ended = false;
  let wake = null;
  stream.on("data", (c) => {
    chunks.push(c);
    have += c.length;
    if (have >= size * 3) stream.pause();
    wake?.();
  });
  stream.on("end", () => {
    ended = true;
    wake?.();
  });
  return async () => {
    while (have < size && !ended) await new Promise((r) => (wake = r));
    wake = null;
    if (have < size) return null;
    const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const frame = Buffer.from(all.subarray(0, size));
    const rest = all.subarray(size);
    chunks = rest.length ? [rest] : [];
    have = rest.length;
    if (have < size * 3) stream.resume();
    return frame;
  };
};

/**
 * src → dst (mp4, outFps кадров/с, без звука). onProgress(0..1).
 * Возвращает "skip", если кадров и так хватает.
 */
export const smoothVideo = async ({ src, dst, ffmpeg, ffprobe, env, cvFile, outFps = 120, onProgress = () => {} }) => {
  const info = await probe(ffprobe, src, env);
  if (info.fps >= outFps * 0.9) return "skip";
  const { w, h } = info;
  const cv = await loadCv(cvFile);
  const size = w * h * 4;

  const dec = spawn(ffmpeg, ["-v", "error", "-i", src, "-an", "-vf", `crop=${w}:${h}:0:0`, "-f", "image2pipe", "-c:v", "rawvideo", "-pix_fmt", "rgba", "-"], {
    env,
    windowsHide: true,
  });
  const enc = spawn(
    ffmpeg,
    [
      "-v", "error", "-y",
      "-f", "image2pipe", "-c:v", "png", "-framerate", String(outFps), "-i", "-",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "15", "-pix_fmt", "yuv420p", "-r", String(outFps), "-movflags", "+faststart", dst,
    ],
    { env, windowsHide: true },
  );
  let decErr = "";
  let encErr = "";
  dec.stderr.on("data", (d) => (decErr += d));
  enc.stderr.on("data", (d) => (encErr += d));
  const encDone = new Promise((resolve) => enc.on("close", resolve));
  enc.stdin.on("error", () => {});
  // PNG без сжатия — быстро; сжимать всё равно будет H.264
  const put = async (mat) => {
    const png = await sharp(Buffer.from(mat.data), { raw: { width: w, height: h, channels: 4 } })
      .png({ compressionLevel: 0, adaptiveFiltering: false })
      .toBuffer();
    if (!enc.stdin.write(png)) await new Promise((r) => enc.stdin.once("drain", r));
  };
  const next = frameReader(dec.stdout, size);

  const sc = Math.min(1, FLOW_SIDE / Math.max(w, h));
  const sw = Math.max(2, Math.round(w * sc));
  const sh = Math.max(2, Math.round(h * sc));
  const SM = new cv.Size(sw, sh);
  const FULL = new cv.Size(w, h);
  // сетка координат полного кадра (CV_32FC2): карта для remap = сетка + поток
  const grid = new cv.Mat(h, w, cv.CV_32FC2);
  {
    const g = grid.data32F;
    let i = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) (g[i++] = x), (g[i++] = y);
  }
  const mats = [];
  const M = (...a) => {
    const m = new cv.Mat(...a);
    mats.push(m);
    return m;
  };
  const A = M(h, w, cv.CV_8UC4);
  const B = M(h, w, cv.CV_8UC4);
  const smallA = M(), smallB = M(), ga = M(), gb = M(), diff = M();
  const f01 = M(), f10 = M(), ft = M(), ftFull = M(), map0 = M(), map1 = M(), wa = M(), wb = M(), out = M(), none = M();
  const gray = (img, small, g) => {
    cv.resize(img, small, SM, 0, 0, cv.INTER_AREA);
    cv.cvtColor(small, g, cv.COLOR_RGBA2GRAY);
  };
  const flow = (p, q, f) => cv.calcOpticalFlowFarneback(p, q, f, 0.5, 4, 21, 3, 5, 1.1, 0);
  const mapFor = (k01, k10, map) => {
    cv.addWeighted(f01, k01, f10, k10, 0, ft);
    cv.resize(ft, ftFull, FULL, 0, 0, cv.INTER_LINEAR);
    cv.addWeighted(grid, 1, ftFull, 1 / sc, 0, map);
  };

  try {
    let fa = await next();
    if (!fa) throw new Error("пустое видео: " + decErr.slice(-200));
    A.data.set(fa);
    gray(A, smallA, ga);
    let i = 0; // номер кадра A
    let n = 0; // сколько кадров вывода уже записано
    const ratio = outFps / info.fps;
    for (;;) {
      const fb = await next();
      if (!fb) break;
      B.data.set(fb);
      gray(B, smallB, gb);
      const first = Math.ceil(i * ratio - 1e-6);
      const last = Math.ceil((i + 1) * ratio - 1e-6);
      const todo = [];
      for (let k = Math.max(first, n); k < last; k++) todo.push(k / ratio - i);
      if (todo.length) {
        cv.absdiff(ga, gb, diff);
        const cut = cv.mean(diff)[0] > 38; // смена сцены — не смешиваем
        const needFlow = !cut && todo.some((al) => al > 0.02 && al < 0.98);
        if (needFlow) {
          flow(ga, gb, f01);
          flow(gb, ga, f10);
        }
        for (const al of todo) {
          if (al < 0.02 || (cut && al < 0.5)) await put(A);
          else if (al > 0.98 || cut) await put(B);
          else {
            // поток из момента t к соседним кадрам (приближение Super SloMo)
            mapFor(-(1 - al) * al, al * al, map0);
            mapFor((1 - al) * (1 - al), -al * (1 - al), map1);
            cv.remap(A, wa, map0, none, cv.INTER_LINEAR, cv.BORDER_REPLICATE);
            cv.remap(B, wb, map1, none, cv.INTER_LINEAR, cv.BORDER_REPLICATE);
            cv.addWeighted(wa, 1 - al, wb, al, 0, out);
            await put(out);
          }
          n++;
        }
      }
      // B становится A
      B.copyTo(A);
      gb.copyTo(ga);
      i++;
      if (info.frames && i % 5 === 0) onProgress(Math.min(0.99, i / info.frames));
    }
    await put(A); // последний кадр
  } catch (e) {
    dec.kill();
    enc.stdin.destroy();
    throw e;
  } finally {
    for (const m of mats) m.delete();
    grid.delete();
  }
  enc.stdin.end();
  const code = await encDone;
  if (code !== 0) throw new Error("не записалось: " + encErr.slice(-300));
  onProgress(1);
  return "ok";
};

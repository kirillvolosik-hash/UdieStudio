// Файлы движка MediaPipe (слежение за головой, лица) — в окно приложения: app/public/mediapipe-wasm
import fs from "node:fs";
import path from "node:path";

const src = path.resolve("node_modules/@mediapipe/tasks-vision/wasm");
const dst = path.resolve("app/public/mediapipe-wasm");
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });
console.log("mediapipe wasm:", fs.readdirSync(dst).join(", "));

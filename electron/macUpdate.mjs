// Обновление на Маке без подписи Apple. Обычный механизм (Squirrel.Mac в electron-updater) ставит
// только подписанные платной подписью версии — поэтому делаем сами:
// latest-mac.yml из выпуска на GitHub → zip новой версии → проверка sha512 → распаковка (ditto) →
// после выхода из программы маленький скрипт подменяет «Udie Studio.app» и открывает новую.
// Скачанное самой программой Мак не помечает «из интернета», поэтому новая версия открывается без вопросов.
import { app, net } from "electron";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REPO = "kirillvolosik-hash/UdieStudio";
// UDIE_UPDATE_URL — только для проверки обновления на GitHub (test/mac-update.sh)
const BASE = process.env.UDIE_UPDATE_URL || `https://github.com/${REPO}/releases/latest/download`;

const newer = (a, b) => {
  const x = a.split(/[.-]/).map(Number);
  const y = b.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

// маленький разбор latest-mac.yml: version и files (url, sha512, size)
const parseYml = (t) => {
  const version = t.match(/^version:\s*['"]?([^'"\s]+)/m)?.[1];
  const files = [];
  for (const m of t.matchAll(/-\s+url:\s*(\S+)\s+sha512:\s*(\S+)(?:\s+size:\s*(\d+))?/g)) files.push({ url: m[1], sha512: m[2], size: Number(m[3] || 0) });
  return { version, files };
};

// .app, из которого запущена программа: …/Udie Studio.app/Contents/MacOS/UdieStudio
export const appBundle = () => path.resolve(path.dirname(process.execPath), "..", "..");

// Можно ли подменять программу на месте. Нельзя — объясняем, что сделать.
export const whyCannot = () => {
  const b = appBundle();
  if (!b.endsWith(".app")) return "программа запущена не из .app";
  if (b.startsWith("/Volumes/")) return "программа открыта прямо из установочного окна — перетащи её в «Программы»";
  if (b.includes("/AppTranslocation/")) return "Мак запустил программу из временной папки — перетащи её в «Программы» и открой оттуда";
  try {
    fs.accessSync(path.dirname(b), fs.constants.W_OK);
  } catch {
    return `нет доступа к папке ${path.dirname(b)}`;
  }
  return null;
};

const download = async (url, file, onProgress) => {
  const r = await net.fetch(url);
  if (!r.ok) throw new Error(`скачивание: ${r.status}`);
  const total = Number(r.headers.get("content-length") || 0);
  const out = fs.createWriteStream(file);
  const hash = createHash("sha512");
  let got = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
    got += value.length;
    if (!out.write(value)) await new Promise((res) => out.once("drain", res));
    if (total) onProgress?.(got / total);
  }
  await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
  return hash.digest("base64");
};

/**
 * Проверить и скачать обновление. Возвращает { version, apply } или null.
 * apply() — подменить программу и открыть новую (вызывать перед выходом).
 */
export const checkMacUpdate = async ({ log }) => {
  const r = await net.fetch(`${BASE}/latest-mac.yml`, { cache: "no-store" });
  if (!r.ok) throw new Error(`нет latest-mac.yml: ${r.status}`);
  const { version, files } = parseYml(await r.text());
  if (!version || !newer(version, app.getVersion())) return null;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const f = files.find((x) => x.url.endsWith(".zip") && x.url.includes(arch)) ?? files.find((x) => x.url.endsWith(".zip"));
  if (!f) throw new Error("в выпуске нет zip для Мака");
  const why = whyCannot();
  if (why) return { version, cannot: why };

  const dir = path.join(app.getPath("userData"), "update");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const zip = path.join(dir, "new.zip");
  log("upd", `качаю ${version}: ${f.url}`);
  const sum = await download(`${BASE}/${f.url}`, zip);
  if (sum !== f.sha512) throw new Error("файл обновления повреждён (sha512 не совпал)");
  const unz = path.join(dir, "app");
  await new Promise((res, rej) => execFile("/usr/bin/ditto", ["-x", "-k", zip, unz], (e) => (e ? rej(e) : res())));
  const name = fs.readdirSync(unz).find((n) => n.endsWith(".app"));
  if (!name) throw new Error("в zip нет программы");
  const fresh = path.join(unz, name);
  fs.rmSync(zip, { force: true });
  log("upd", `готово к установке: ${fresh}`);

  let applied = false;
  const apply = (reopen = true) => {
    if (applied) return;
    applied = true;
    const target = appBundle();
    const old = path.join(dir, "old.app");
    // ждём, пока эта программа закроется; старую версию — в папку обновлений (не в корзину),
    // новую — на её место; снимаем метку «из интернета» на всякий случай; открываем
    const sh = [
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done`,
      `rm -rf "${old}"`,
      `mv "${target}" "${old}" && mv "${fresh}" "${target}" || { [ -d "${old}" ] && [ ! -d "${target}" ] && mv "${old}" "${target}"; exit 1; }`,
      `xattr -dr com.apple.quarantine "${target}" 2>/dev/null`,
      reopen ? `open "${target}"` : "true",
      `rm -rf "${old}"`,
    ].join("\n");
    spawn("/bin/sh", ["-c", sh], { detached: true, stdio: "ignore" }).unref();
  };
  return { version, apply };
};

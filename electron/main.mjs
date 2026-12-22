// Приложение «Udie Studio» (Electron): поднимает сервер (server/server.mjs) отдельным процессом,
// открывает окно и раз в запуск проверяет обновления на GitHub. На Маке — своё обновление
// (electron/macUpdate.mjs): подписи Apple нет, а стандартное без неё не ставится.
import { app, BrowserWindow, Menu, dialog, shell, utilityProcess } from "electron";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkMacUpdate } from "./macUpdate.mjs";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TITLE = "Udie Studio — KIRXSHA";

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let server = null;
let port = 0;
let quitting = false;
const lastErr = []; // последние строки ошибок сервера — показываем в окне, если он упал

const log = (...a) => {
  try {
    fs.appendFileSync(path.join(app.getPath("userData"), "app.log"), `[${new Date().toISOString()}] ${a.join(" ")}\n`);
  } catch {
    /* не страшно */
  }
};

// Windows: библиотеки Visual C++ лежат рядом с программой — пусть их находит рендер
const serverPath = () => {
  if (process.platform !== "win32" || !app.isPackaged) return {};
  const key = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "Path";
  return { [key]: [path.dirname(process.execPath), process.env[key]].filter(Boolean).join(";") };
};

const startServer = () =>
  new Promise((resolve, reject) => {
    const DATA = app.getPath("userData");
    const OUT = path.join(app.getPath("videos"), "Udie");
    server = utilityProcess.fork(path.join(HERE, "..", "server", "server.mjs"), [], {
      serviceName: "Udie server",
      stdio: "pipe",
      env: {
        ...process.env,
        ...serverPath(),
        UDIE_DATA: DATA,
        UDIE_OUT: OUT,
        // в собранном приложении — его ресурсы; при разработке (npm run app) сервер берёт всё из проекта
        ...(app.isPackaged ? { UDIE_RES: process.resourcesPath } : {}),
        UDIE_VERSION: app.getVersion(),
      },
    });
    server.stdout?.on("data", (d) => log("server:", String(d).trim()));
    server.stderr?.on("data", (d) => {
      log("server!", String(d).trim());
      lastErr.push(...String(d).trim().split(/\r?\n/));
      lastErr.splice(0, Math.max(0, lastErr.length - 8));
    });
    const timer = setTimeout(() => reject(new Error("сервер не запустился за 60 с")), 60000);
    server.on("message", (m) => {
      if (m?.type === "ready") {
        clearTimeout(timer);
        port = m.port;
        resolve(port);
      } else if (m?.type === "open") {
        if (m.file && fs.existsSync(m.file)) shell.showItemInFolder(m.file);
        else shell.openPath(m.path);
      }
    });
    server.on("exit", (code) => {
      log("server exit", code);
      if (!quitting) {
        const why = lastErr.filter(Boolean).slice(-6).join("\n").slice(-900);
        dialog.showErrorBox(
          TITLE,
          `Внутренняя часть приложения остановилась (код ${code}). Перезапусти приложение.\n\n${why ? `Что случилось:\n${why}\n\n` : ""}Журнал: ${path.join(DATA, "app.log")}`,
        );
        // обновление (если уже скачалось) поставится при выходе — так исправление дойдёт и до сломанной версии
        setTimeout(() => app.quit(), updating ? 60000 : 0);
      }
    });
  });

const createWindow = () => {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: TITLE,
    backgroundColor: "#0b0b0c",
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: false },
  });
  win.on("page-title-updated", (e) => e.preventDefault());
  win.loadURL(`http://127.0.0.1:${port}/`);
  // ссылки наружу — в обычном браузере
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(`http://127.0.0.1:${port}`)) shell.openExternal(url);
    return { action: "deny" };
  });
  // «Скачать» готовый ролик — спросить, куда сохранить
  win.webContents.session.on("will-download", (_e, item) => {
    item.setSaveDialogOptions({ title: "Сохранить ролик", defaultPath: path.join(app.getPath("downloads"), item.getFilename()) });
  });
};

// Обновления: ищем новую версию на GitHub, качаем в фоне, ставим при выходе.
let updating = false; // идёт скачивание обновления — не закрываемся сразу, даже если сервер упал
let macApply = null; // скачанное обновление для Мака: поставить при выходе
const askRestart = async (version, restart) => {
  if (!win) return restart();
  const r = await dialog.showMessageBox(win, {
    type: "info",
    message: `Обновление ${version} скачано`,
    detail: "Новое в эдитах и исправления. Перезапустить программу сейчас? Если нет — обновление встанет, когда ты её закроешь.",
    buttons: ["Перезапустить", "Позже"],
    defaultId: 0,
  });
  if (r.response === 0) restart();
};
const checkUpdates = async () => {
  if (!app.isPackaged) return;
  if (process.platform === "darwin") {
    try {
      updating = true;
      const u = await checkMacUpdate({ log });
      updating = false;
      if (!u) return log("upd", "новой версии нет");
      if (u.cannot) {
        log("upd!", u.cannot);
        if (win)
          dialog.showMessageBox(win, {
            type: "info",
            message: `Вышла новая версия ${u.version}`,
            detail: `Поставить её сама программа не может: ${u.cannot}.`,
            buttons: ["Хорошо"],
          });
        return;
      }
      macApply = u.apply;
      if (process.env.UDIE_UPDATE_AUTO === "1") {
        // проверка обновления на GitHub: без вопросов — поставить и выйти
        quitting = true;
        return app.quit();
      }
      // окна нет (сервер не запустился) — сразу ставим исправленную версию
      await askRestart(u.version, () => {
        quitting = true;
        macApply(true);
        app.quit();
      });
    } catch (e) {
      updating = false;
      log("update check failed", e?.message ?? e);
    }
    return;
  }
  try {
    const { autoUpdater } = require("electron-updater");
    autoUpdater.logger = { info: (m) => log("upd", m), warn: (m) => log("upd!", m), error: (m) => log("upd!!", m), debug: () => {} };
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("update-available", (info) => {
      log("update available", info.version);
      updating = true;
    });
    autoUpdater.on("update-downloaded", (info) => {
      log("update downloaded", info.version);
      updating = false;
      askRestart(info.version, () => {
        quitting = true;
        autoUpdater.quitAndInstall();
      });
    });
    await autoUpdater.checkForUpdates();
  } catch (e) {
    log("update check failed", e?.message ?? e);
  }
};

app.on("second-instance", () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(
    process.platform === "darwin"
      ? Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }])
      : null,
  );
  // обновления проверяем сразу, а не после запуска сервера: если эта версия сломана на компьютере,
  // исправленная всё равно скачается и встанет
  void checkUpdates();
  try {
    await startServer();
  } catch (e) {
    log("start failed", e.message);
    dialog.showErrorBox(TITLE, `Не получилось запустить приложение: ${e.message}`);
    setTimeout(() => app.quit(), updating ? 60000 : 0);
    return;
  }
  createWindow();
});

app.on("window-all-closed", () => {
  quitting = true;
  app.quit();
});
app.on("before-quit", () => {
  quitting = true;
  server?.kill();
  // закрыл программу, не перезапуская, — обновление встаёт, новая версия откроется в следующий раз
  macApply?.(false);
});

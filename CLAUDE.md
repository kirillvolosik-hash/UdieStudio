# Udie Studio — KIRXSHA (UdieStudio)

Отдельная программа для Мака (Apple Silicon) со стилем UDIESTYLE из студии монтажа Кирилла
(`kirillvolosik-hash/VideoEditor`). Кирилл раздаёт её друзьям; обновления у них ставятся сами.
Трек + видео → эдит под бит → ролик mp4. Без Python, без Claude, без входа куда-либо.
Сделана по образцу `kirillvolosik-hash/TitryStudio` (там же устройство, подвохи и история).

## Правила (от Кирилла)
- Пиши по-русски, на «ты», коротко, простыми словами. В конце: что сделано, что проверено, что ему делать.
- Коммит и push на GitHub — **только когда он попросит**. Выпуск версии = push в main с новой версией: тоже только по его просьбе.
- **Ничего не удалять без его «да»** (даже временное). Скачивать файлы по ссылкам — только после «да» (назвать источник и размер).
- Токены, пароли, `.env` — не в git и не в чат.
- Кирилл пользуется только сайтом claude.ai — терминала у него нет. Всё, что надо сделать на его стороне, — кнопками на GitHub.

## Как устроено
- `electron/main.mjs` — окно; поднимает сервер отдельным процессом (`utilityProcess`), раз в запуск проверяет обновления.
- `electron/macUpdate.mjs` — **своё обновление на Маке**: подписи Apple нет, а Squirrel.Mac (electron-updater)
  без неё не ставит. `latest-mac.yml` из выпуска → zip → sha512 → `ditto` → после выхода скрипт подменяет `.app`
  и открывает новую. Не работает, если программа открыта из dmg (`/Volumes`) или из AppTranslocation — тогда подсказка.
  Проверяется на GitHub (`test/mac-update.sh`, переменные `UDIE_UPDATE_URL`, `UDIE_UPDATE_AUTO`).
- `server/server.mjs` — загрузка, `/api/smooth`, `/api/render`. Пути: `UDIE_DATA` (userData), `UDIE_OUT` (Фильмы/Udie),
  `UDIE_RES` (ресурсы собранного приложения).
- `engine/smooth.mjs` — плавное замедление (порт `tools/smooth.py` студии): opencv.js (WASM, файл из окна
  `app/public/models/opencv.js`) в Node, поток Фарнебека (DIS в opencv.js нет), 120 к/с. Кадры из ffmpeg — сырые RGBA,
  обратно — PNG через sharp (сырые кадры на вход через трубу ffmpeg из Remotion не берёт). Считается в потоке
  (`engine/smooth-worker.mjs`, `server/smooth.mjs`), если поток не завёлся — в самом сервере.
- `app/` и `remotion/` — **копия из TitryStudio** (а она — из VideoEditor) + флаги `app/flavor.ts`:
  `UDIE_APP = true` (только стиль UDIESTYLE), `STANDALONE` (нет помощника Claude, танцев с TikTok), `TITRY_APP = false`.
- Модели окна (`app/public/models`: поза, лица, opencv.js) — из VideoEditor; `app/public/mediapipe-wasm` копируется
  из `node_modules/@mediapipe/tasks-vision/wasm` при `npm run build:ui` (`scripts/copy-wasm.mjs`, в git не лежит).

## Чего нет (пока)
- «Танцы сами» (подбор видео с TikTok): в студии — yt-dlp и модели на Python (`dances.mjs`, `tools/dance_check.py`).
- Сборка для Intel-Маков (x64): нужен свой компоновщик Remotion и Chrome под x64.

## Подвохи (из TitryStudio)
- ffmpeg из Remotion урезан: нет фильтров select/minterpolate, сырые кадры на вход через трубу не берёт (PNG — берёт).
- Всё, что сервер берёт в собранной программе (и что требуют её библиотеки, например `react` для `@remotion/renderer`),
  должно быть в `dependencies`, не в `devDependencies` — иначе «Внутренняя часть приложения остановилась (код 1)».
- Проверять собранную программу только из копии **вне папки проекта**: изнутри она находит `node_modules` проекта и проверка врёт.
- Репозиторий должен быть **публичным**: иначе программы друзей не видят выпуски (обновления) и Mac-сборка на GitHub платная.

## Как выпустить обновление
1. Поднять `version` в `package.json`, написать раздел в `CHANGELOG.md`.
2. Коммит и push в `main` (только с разрешения Кирилла). Выпуск собирается сам, если выпуска `v<версия>` ещё нет.
3. GitHub Actions (`.github/workflows/release.yml`, macos): сборка → проверка целиком (`test/e2e.cjs`: трек и видео →
   эдит → плавность → ролик) → проверка обновления → выпуск с dmg и zip.

## Локально (в облачной сессии, Linux)
- `npm ci`; браузер — `vendor/chrome` (ссылка на Chrome Headless Shell из Playwright).
- `npm run build`, сервер: `UDIE_DATA=<папка> PORT=4420 node server/server.mjs`, проверка: `node test/e2e.cjs http://127.0.0.1:4420`.
- Собранная: `npx electron-builder --linux dir`, скопировать `release/linux-unpacked` наружу,
  `xvfb-run -a node test/e2e.cjs <копия>/UdieStudio --no-sandbox`.

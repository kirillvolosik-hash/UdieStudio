// Проверка программы целиком, как это сделал бы человек: мастер → UDIESTYLE → трек и видео →
// эдит → плавные версии клипов → экспорт ролика.
// Запуск: node test/e2e.cjs <путь к программе | http://адрес-сервера> [доп. флаги]
// Нужен playwright-core (или playwright). Код выхода 0 — всё работает.
const pw = require(process.env.PW_MODULE || "playwright-core");
const fs = require("fs");
const path = require("path");
const FIX = path.join(__dirname, "fixtures");
const SHOTS = process.env.E2E_SHOTS || path.join(__dirname, "..", "e2e-shots");
fs.mkdirSync(SHOTS, { recursive: true });
const sec = (t0) => Math.round((Date.now() - t0) / 1000) + "s";
const target = process.argv[2];

(async () => {
  let app = null;
  let br = null;
  let p;
  if (/^https?:/.test(target)) {
    br = await pw.chromium.launch();
    p = await br.newPage({ viewport: { width: 1440, height: 900 } });
    await p.goto(target);
  } else {
    app = await pw._electron.launch({ executablePath: target, args: process.argv.slice(3), env: { ...process.env }, timeout: 120000 });
    p = await app.firstWindow();
  }
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.waitForSelector(".wzCard", { timeout: 120000 });
  console.log("окно:", await p.title());
  const cards = await p.locator(".wzCard").allTextContents();
  console.log("стили:", cards.join(" | "));
  if (cards.length !== 1 || !/UDIESTYLE/.test(cards[0])) throw new Error("в мастере должен быть один стиль UDIESTYLE");
  await p.screenshot({ path: `${SHOTS}/1-start.png` });
  await p.locator(".wzCard").first().click();
  await p.waitForTimeout(800);
  await p.locator("input[type=file][multiple]").setInputFiles(["song.mp3", "dance1.mp4", "dance2.mp4", "dance3.mp4"].map((f) => `${FIX}/${f}`));
  await p.locator(".wzFields input").first().fill("PHONK TEST");
  await p.waitForTimeout(3000);
  await p.screenshot({ path: `${SHOTS}/2-materials.png` });
  if (await p.locator("text=Подобрать танцы сами").count()) throw new Error("кнопка танцев с TikTok не должна показываться");
  await p.locator(".wzGo").click();
  const t0 = Date.now();
  while (await p.locator(".wizard").count()) {
    await p.waitForTimeout(1000);
    if (Date.now() - t0 > 10 * 60000) throw new Error("мастер не закрылся");
  }
  console.log("эдит собран за", sec(t0));
  await p.waitForTimeout(2000);
  await p.screenshot({ path: `${SHOTS}/3-editor.png` });
  // плавные версии клипов: пока считаются — на кнопке «Плавность N%»
  const s0 = Date.now();
  let label = "";
  for (;;) {
    label = ((await p.locator("button.export").textContent()) || "").trim();
    if (!/Плавность/.test(label)) break;
    if (Date.now() - s0 > 20 * 60000) throw new Error("плавность не досчиталась: " + label);
    await p.waitForTimeout(3000);
  }
  console.log("плавность за", sec(s0), "→", label);
  await p.locator("button.export").click();
  await p.waitForTimeout(800);
  await p.locator(".modalBox button.primary").click();
  const r0 = Date.now();
  let t = "";
  while (Date.now() - r0 < 20 * 60000) {
    await p.waitForTimeout(3000);
    t = (await p.locator(".jobCard").textContent().catch(() => "")) || "";
    if (/Ролик готов|не получился/i.test(t)) break;
  }
  console.log("экспорт за", sec(r0) + ":", t.slice(0, 120));
  await p.screenshot({ path: `${SHOTS}/4-done.png` });
  if (!/Ролик готов/i.test(t)) throw new Error("ролик не отрендерился");
  if (errors.length) console.log("ошибки страницы:", errors.slice(0, 5));
  await (app ?? br).close();
  console.log("E2E OK");
})().catch((e) => {
  console.error("E2E FAIL:", e.message);
  process.exit(1);
});

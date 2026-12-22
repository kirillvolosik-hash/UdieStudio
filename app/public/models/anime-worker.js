// Фоновый поток: поиск аниме-лиц через OpenCV.
// Живёт отдельно от страницы, чтобы OpenCV не мешал MediaPipe
// и чтобы окно никогда не подвисало.
importScripts("opencv.js");

let ready = null;

const init = () =>
  (ready ??= (async () => {
    // Ждём, пока движок проснётся. Нельзя делать await self.cv —
    // у этой сборки объект «похож на промис» и await зацикливается.
    const started = Date.now();
    while (!(self.cv && self.cv.Mat && self.cv.CascadeClassifier)) {
      if (Date.now() - started > 20000) throw new Error("OpenCV не запустился");
      await new Promise((r) => setTimeout(r, 50));
    }
    const cv = self.cv;
    const xml = new Uint8Array(await (await fetch("lbpcascade_animeface.xml")).arrayBuffer());
    cv.FS_createDataFile("/", "anime.xml", xml, true, false, false);
    const cascade = new cv.CascadeClassifier();
    if (!cascade.load("anime.xml")) throw new Error("модель аниме-лиц не загрузилась");
    return { cascade }; // в обёртке: сам cv отдавать из async нельзя
  })());

self.onmessage = async ({ data: { id, width, height, pixels } }) => {
  try {
    const { cascade } = await init();
    const cv = self.cv;
    const src = cv.matFromImageData(new ImageData(new Uint8ClampedArray(pixels), width, height));
    const gray = new cv.Mat();
    const faces = new cv.RectVector();
    try {
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.equalizeHist(gray, gray);
      const min = Math.round(Math.min(width, height) * 0.08);
      cascade.detectMultiScale(gray, faces, 1.08, 4, 0, new cv.Size(min, min));
      const out = [];
      for (let i = 0; i < faces.size(); i++) {
        const r = faces.get(i);
        out.push({ x: r.x / width, y: r.y / height, w: r.width / width, h: r.height / height });
      }
      self.postMessage({ id, faces: out });
    } finally {
      src.delete();
      gray.delete();
      faces.delete();
    }
  } catch (e) {
    self.postMessage({ id, error: String((e && e.message) || e) });
  }
};

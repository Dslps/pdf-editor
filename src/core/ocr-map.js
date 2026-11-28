// Результат Tesseract (blocks) → компактная структура для невидимого текстового слоя.
// Координаты — пиксели картинки; scale — пикселей на единицу экрана, origin — левый верх страницы на экране.
export function toOcrPayload(data, scale, origin) {
  const lines = [];
  for (const b of data.blocks ?? []) {
    for (const p of b.paragraphs ?? []) {
      for (const l of p.lines ?? []) {
        const words = (l.words ?? [])
          .filter((w) => w.text && w.text.trim() && (w.confidence ?? 100) > 10)
          .map((w) => ({ text: w.text.trim(), bbox: w.bbox, conf: w.confidence }));
        if (!words.length) continue;
        lines.push({
          words,
          bbox: l.bbox,
          baseline: l.baseline,
          rowHeight: l.rowAttributes?.rowHeight ?? (l.bbox.y1 - l.bbox.y0),
        });
      }
    }
  }
  return { scale, origin, lines };
}

import { encode } from "uqr";

/**
 * Render a QR code as a crisp, self-contained inline SVG. Uses a 4-module white quiet zone and
 * dark modules regardless of dashboard theme so phone cameras scan reliably in dark mode too.
 */
export function renderQrSvg(data: string): string {
  const qr = encode(data, { ecc: "M", border: 4 });
  const { size, data: matrix } = qr;
  const parts: string[] = [];

  for (let y = 0; y < size; y += 1) {
    const row = matrix[y];
    if (!row) continue;
    let x = 0;
    while (x < size) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < size && row[x]) {
        x += 1;
      }
      parts.push(`M${String(start)} ${String(y)}h${String(x - start)}v1h-${String(x - start)}z`);
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(size)} ${String(size)}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="QR code for one-time sign-in link">` +
    `<rect width="${String(size)}" height="${String(size)}" fill="#ffffff"/>` +
    `<path d="${parts.join("")}" fill="#161513"/>` +
    `</svg>`
  );
}

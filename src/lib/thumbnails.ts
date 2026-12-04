import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

// 2x the dashboard's 52x39 thumbnail box.
export const THUMB_WIDTH = 104;
export const THUMB_HEIGHT = 78;
export const THUMB_CONTENT_TYPE = "image/webp";

const RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/tiff"]);
const FFMPEG_TIMEOUT_MS = 30_000;

// Long edge of the image shown on the asset detail page.
export const PREVIEW_EDGE = 1600;

export type Renditions = {
  thumb: Buffer;
  color: string;
  /** Null when the original is the better thing to show: an animated GIF, or an image already smaller than its preview. */
  preview: Buffer | null;
  width: number;
  height: number;
};

export function canThumbnail(contentType: string): boolean {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return RASTER_TYPES.has(base) || base.startsWith("video/");
}

/** A small WebP thumbnail, a display-size WebP preview and the upright dimensions, or null when the file can't be previewed. */
export async function makeRenditions(bytes: Buffer, contentType: string): Promise<Renditions | null> {
  if (!canThumbnail(contentType)) {
    return null;
  }
  const type = contentType.toLowerCase();
  try {
    if (type.startsWith("video/")) {
      const frame = await videoFrame(bytes);
      return frame ? await fromImage(frame, true) : null;
    }
    const renditions = await fromImage(bytes, !type.startsWith("image/gif"));
    if (renditions.preview && renditions.preview.byteLength >= bytes.byteLength) {
      renditions.preview = null;
    }
    return renditions;
  } catch {
    return null;
  }
}

async function fromImage(bytes: Buffer, withPreview: boolean): Promise<Renditions> {
  const { autoOrient } = await sharp(bytes).metadata();
  const thumb = await sharp(bytes)
    .autoOrient()
    .resize(THUMB_WIDTH, THUMB_HEIGHT, { fit: "cover" })
    .webp({ quality: 72 })
    .toBuffer();
  const preview = withPreview
    ? await sharp(bytes)
        .autoOrient()
        .resize(PREVIEW_EDGE, PREVIEW_EDGE, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer()
    : null;
  const { dominant } = await sharp(thumb).stats();
  const hex = [dominant.r, dominant.g, dominant.b].map((c) => c.toString(16).padStart(2, "0")).join("");
  return { thumb, color: `#${hex}`, preview, width: autoOrient.width, height: autoOrient.height };
}

async function videoFrame(bytes: Buffer): Promise<Buffer | null> {
  const dir = await mkdtemp(join(tmpdir(), "postplan-thumb-"));
  try {
    const input = join(dir, "video");
    await writeFile(input, bytes);
    return await new Promise<Buffer | null>((resolve) => {
      const proc = spawn(
        "ffmpeg",
        ["-v", "error", "-i", input, "-vf", "thumbnail=30", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-"],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => proc.kill("SIGKILL"), FFMPEG_TIMEOUT_MS);
      proc.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      proc.on("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
      proc.on("close", (code) => {
        clearTimeout(timer);
        const frame = Buffer.concat(chunks);
        resolve(code === 0 && frame.byteLength > 0 ? frame : null);
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

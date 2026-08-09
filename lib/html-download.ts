import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type DownloadedHtml = {
  html: string;
  htmlBytes: number;
  filePath: string;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Log HTML → markdown byte size reduction. */
export function logHtmlToMarkdownSizeReduction(
  htmlBytes: number,
  markdown: string,
): void {
  const markdownBytes = Buffer.byteLength(markdown, "utf8");
  const savedBytes = htmlBytes - markdownBytes;
  const pctReduced =
    htmlBytes > 0 ? ((savedBytes / htmlBytes) * 100).toFixed(1) : "0.0";

  console.log(
    `[size] html ${formatBytes(htmlBytes)} → markdown ${formatBytes(markdownBytes)} ` +
      `(${pctReduced}% smaller, ${formatBytes(Math.max(savedBytes, 0))} saved)`,
  );
}

/**
 * Download HTML from a public R2 URL into a temp folder, run `work`, then
 * always delete the folder (success or error).
 */
export async function withDownloadedHtml<T>(
  publicUrl: string,
  work: (downloaded: DownloadedHtml) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "career-scraper-extract-"));
  const filePath = join(dir, "page.html");

  try {
    const res = await fetch(publicUrl);
    if (!res.ok) {
      throw new Error(
        `Failed to download HTML (${res.status}): ${publicUrl}`,
      );
    }

    const html = await res.text();
    await writeFile(filePath, html, "utf8");

    const onDisk = await readFile(filePath, "utf8");
    const htmlBytes = Buffer.byteLength(onDisk, "utf8");

    return await work({ html: onDisk, htmlBytes, filePath });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

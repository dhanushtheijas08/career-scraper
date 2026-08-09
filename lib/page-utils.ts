/**
 * Strip noisy chrome from job pages. Runs inside Playwright via page.evaluate.
 * Must stay self-contained (no outer-scope references).
 */
export function cleanHtmlInPage(): string {
  const body = document.body.cloneNode(true) as HTMLBodyElement;

  body
    .querySelectorAll(
      `
        script,
        style,
        noscript,
        header,
        footer,
        nav,
        iframe,
        svg,
        canvas,
        img,
        picture,
        video,
        audio,
        meta,
        code,
        link
    `,
    )
    .forEach((el) => el.remove());

  body.querySelectorAll("*").forEach((el) => {
    [...el.attributes].forEach((attr) => {
      el.removeAttribute(attr.name);
    });
  });

  const removeComments = (node: Node) => {
    [...node.childNodes].forEach((child) => {
      if (child.nodeType === Node.COMMENT_NODE) {
        child.parentNode?.removeChild(child);
      } else {
        removeComments(child);
      }
    });
  };

  removeComments(body);
  return body.innerHTML;
}

/** Shared navigation waits used by discover + page scrapers. */
export async function waitForPage(
  page: import("playwright").Page,
  timeoutMs?: number | null,
): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  try {
    await page.waitForLoadState("networkidle", { timeout: 8000 });
  } catch {
    // optional
  }
  if (timeoutMs && timeoutMs > 0) {
    await page.waitForTimeout(timeoutMs);
  }
}

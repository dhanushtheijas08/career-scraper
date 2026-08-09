/**
 * Listing-page pagination helpers for discovery (index.ts).
 * Most sources use pagination_mode = none; enabled sources cap at max_pages (default 3).
 */

export type PaginationMode = "none" | "url_param" | "click_next";

export type UrlParamPaginationConfig = {
  param: string;
  step?: number;
  /** First page value when param is absent from listing_url. */
  start?: number;
};

export type ClickNextPaginationConfig = {
  selector: string;
  /** When set, next is unavailable if this selector matches a visible disabled control. */
  disabledSelector?: string;
};

export type PaginationConfig =
  | UrlParamPaginationConfig
  | ClickNextPaginationConfig;

const DEFAULT_MAX_PAGES = 3;

export function resolveMaxPages(raw: number | null | undefined): number {
  if (typeof raw === "number" && raw > 0) return raw;
  return DEFAULT_MAX_PAGES;
}

export function parseUrlParamConfig(
  raw: Record<string, unknown> | null | undefined,
): UrlParamPaginationConfig | null {
  if (!raw || typeof raw.param !== "string" || !raw.param.trim()) return null;

  const step =
    typeof raw.step === "number" && raw.step > 0 ? raw.step : 1;
  const start =
    typeof raw.start === "number" && raw.start >= 0 ? raw.start : 0;

  return { param: raw.param.trim(), step, start };
}

export function parseClickNextConfig(
  raw: Record<string, unknown> | null | undefined,
): ClickNextPaginationConfig | null {
  if (!raw || typeof raw.selector !== "string" || !raw.selector.trim()) {
    return null;
  }

  const disabledSelector =
    typeof raw.disabledSelector === "string" && raw.disabledSelector.trim()
      ? raw.disabledSelector.trim()
      : undefined;

  return { selector: raw.selector.trim(), disabledSelector };
}

/** Build listing URL for page index (0-based) when using url_param pagination. */
export function buildListingUrlForPage(
  listingUrl: string,
  pageIndex: number,
  config: UrlParamPaginationConfig,
): string {
  const url = new URL(listingUrl);
  const currentRaw = url.searchParams.get(config.param);
  const start =
    currentRaw !== null && currentRaw !== ""
      ? Number(currentRaw)
      : config.start ?? 0;
  const base = Number.isFinite(start) ? start : config.start ?? 0;
  const value = base + pageIndex * (config.step ?? 1);
  url.searchParams.set(config.param, String(value));
  return url.toString();
}

/** True when another listing page can be loaded (before navigating). */
export async function canGoToNextListingPage(
  page: import("playwright").Page,
  mode: PaginationMode,
  config: Record<string, unknown> | null | undefined,
): Promise<boolean> {
  if (mode === "none") return false;

  if (mode === "url_param") {
    return parseUrlParamConfig(config) !== null;
  }

  if (mode === "click_next") {
    const clickConfig = parseClickNextConfig(config);
    if (!clickConfig) return false;

    const handle = page.locator(clickConfig.selector).first();
    if ((await handle.count()) === 0) return false;
    if (!(await handle.isVisible())) return false;
    if (!(await handle.isEnabled())) return false;

    const ariaDisabled = await handle.getAttribute("aria-disabled");
    if (ariaDisabled === "true") return false;

    if (clickConfig.disabledSelector) {
      const disabled = page.locator(clickConfig.disabledSelector).first();
      if ((await disabled.count()) > 0 && (await disabled.isVisible())) {
        return false;
      }
    }

    return true;
  }

  return false;
}

/** Navigate to the next listing page; returns false when navigation is not possible. */
export async function goToNextListingPage(
  page: import("playwright").Page,
  listingUrl: string,
  pageIndex: number,
  mode: PaginationMode,
  config: Record<string, unknown> | null | undefined,
  timeoutMs: number | null,
): Promise<boolean> {
  if (mode === "none") return false;

  if (mode === "url_param") {
    const urlConfig = parseUrlParamConfig(config);
    if (!urlConfig) return false;

    const nextUrl = buildListingUrlForPage(listingUrl, pageIndex + 1, urlConfig);
    await page.goto(nextUrl, { waitUntil: "domcontentloaded" });
    return true;
  }

  if (mode === "click_next") {
    const clickConfig = parseClickNextConfig(config);
    if (!clickConfig) return false;

    const canNext = await canGoToNextListingPage(page, mode, config);
    if (!canNext) return false;

    await page.locator(clickConfig.selector).first().click();
    if (timeoutMs && timeoutMs > 0) {
      await page.waitForTimeout(timeoutMs);
    }
    return true;
  }

  return false;
}

/** Detect pagination loops (next page shows the same job URLs as before). */
export function isSameJobUrlSet(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((url) => setB.has(url));
}

import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { finishServiceRun, reportKindToServiceType, updateServiceRunLog } from "./pipeline-db";
import { uploadReportText } from "./r2";

/**
 * Run report kinds:
 * - jobs         → discovery (`index.ts`) → reports/DD-MM-YY/jobs-{time}.txt
 * - job-listing  → page scrape (`scrape-pending.ts`) → reports/DD-MM-YY/job-listing-{time}.txt
 * - extract      → AI extract (`extract-pending.ts`) → reports/DD-MM-YY/extract-{time}.txt
 */
export type ReportKind = "jobs" | "job-listing" | "extract";

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";

const CONSOLE_METHODS: ConsoleMethod[] = [
  "log",
  "info",
  "warn",
  "error",
  "debug",
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local date as DD-MM-YY (folder name under reports/). */
function todayFolder(): string {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  return `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${yy}`;
}

/** Clock time HH-MM-SS for the report filename. */
function timeStamp(): string {
  const d = new Date();
  return `${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;
}

function formatArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    value instanceof Error ||
    (value && typeof value === "object" && "message" in (value as object))
  ) {
    const err = value as Error;
    return err.stack ?? `${err.name ?? "Error"}: ${err.message}`;
  }
  try {
    return inspect(value, {
      depth: 6,
      colors: false,
      maxArrayLength: 50,
      breakLength: 120,
    });
  } catch {
    return String(value);
  }
}

function formatLine(level: string, args: unknown[]): string {
  const ts = new Date().toISOString();
  const body = args.map(formatArg).join(" ");
  return `[${ts}] [${level}] ${body}\n`;
}

/**
 * Tee every console + Crawlee log line into a local .txt file, then upload
 * that file to R2 under `reports/{DD-MM-YY}/{kind}-{HH-MM-SS}.txt`.
 *
 * Always call {@link RunReport.finish} in a `finally` so success and failure both upload.
 */
export class RunReport {
  readonly kind: ReportKind;
  readonly dateFolder: string;
  readonly timeLabel: string;
  /** Local path: storage/reports/DD-MM-YY/kind-HH-MM-SS.txt */
  readonly localPath: string;
  /** R2 key: reports/DD-MM-YY/kind-HH-MM-SS.txt */
  readonly r2Key: string;

  private originals = new Map<ConsoleMethod, (...args: unknown[]) => void>();
  private finished = false;
  private lineCount = 0;
  private serviceRunId: string | null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private lastFlushedLineCount = 0;
  private flushInFlight = false;

  private constructor(kind: ReportKind, serviceRunId: string | null) {
    this.serviceRunId = serviceRunId;
    this.kind = kind;
    this.dateFolder = todayFolder();
    this.timeLabel = timeStamp();

    const fileName = `${kind}-${this.timeLabel}.txt`;
    this.localPath = join(
      process.cwd(),
      "storage",
      "reports",
      this.dateFolder,
      fileName,
    );
    this.r2Key = `reports/${this.dateFolder}/${fileName}`;

    mkdirSync(dirname(this.localPath), { recursive: true });
    writeFileSync(
      this.localPath,
      [
        `=== career-scraper report ===`,
        `kind       : ${kind}`,
        `started_at : ${new Date().toISOString()}`,
        `local_path : ${this.localPath}`,
        `r2_key     : ${this.r2Key}`,
        ``,
      ].join("\n"),
      "utf8",
    );

    this.installConsoleTee();
    this.writeRaw(
      formatLine("INFO", [`Report capture started → ${this.localPath}`]),
    );
    this.startLiveFlush();
  }

  private startLiveFlush(): void {
    if (!this.serviceRunId || this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      void this.flushLiveLog();
    }, 2000);
  }

  private stopLiveFlush(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private async flushLiveLog(): Promise<void> {
    if (!this.serviceRunId || this.finished || this.flushInFlight) return;
    if (this.lineCount === this.lastFlushedLineCount) return;

    this.flushInFlight = true;
    try {
      const text = await Bun.file(this.localPath).text();
      await updateServiceRunLog(this.serviceRunId, text, this.lineCount);
      this.lastFlushedLineCount = this.lineCount;
    } catch {
      // never break the run because live log flush failed
    } finally {
      this.flushInFlight = false;
    }
  }

  /** Begin capturing logs for this process run. */
  static start(kind: ReportKind, serviceRunId?: string | null): RunReport {
    const runId =
      serviceRunId?.trim() ||
      process.env.SERVICE_RUN_ID?.trim() ||
      null;
    return new RunReport(kind, runId);
  }

  private installConsoleTee(): void {
    for (const method of CONSOLE_METHODS) {
      const original = console[method].bind(console);
      this.originals.set(method, original as (...args: unknown[]) => void);

      const level = method.toUpperCase();
      console[method] = (...args: unknown[]) => {
        try {
          this.writeRaw(formatLine(level, args));
        } catch {
          // never break the run because logging failed
        }
        original(...args);
      };
    }
  }

  private restoreConsole(): void {
    for (const method of CONSOLE_METHODS) {
      const original = this.originals.get(method);
      if (original) {
        console[method] = original as typeof console.log;
      }
    }
    this.originals.clear();
  }

  private writeRaw(line: string): void {
    appendFileSync(this.localPath, line, "utf8");
    this.lineCount += 1;

    // Flush every 5 lines for responsive live logs in the UI
    if (
      this.serviceRunId &&
      !this.finished &&
      this.lineCount - this.lastFlushedLineCount >= 5
    ) {
      void this.flushLiveLog();
    }
  }

  /** Extra explicit line (beyond console). */
  append(level: string, message: string): void {
    this.writeRaw(formatLine(level, [message]));
  }

  /**
   * Stop capturing, append a footer, upload to R2.
   * Safe to call more than once; always attempts upload when first finishing.
   * @returns public R2 URL, or null if upload failed
   */
  async finish(outcome: "success" | "failed" | "partial" = "success"): Promise<
    string | null
  > {
    if (this.finished) return null;
    this.finished = true;
    this.stopLiveFlush();

    // Write footer while tee is still active so it lands in the file first
    const footer = [
      ``,
      `=== end of report ===`,
      `finished_at : ${new Date().toISOString()}`,
      `outcome     : ${outcome}`,
      `lines       : ${this.lineCount}`,
      ``,
    ].join("\n");
    this.writeRaw(footer);

    this.restoreConsole();

    let publicUrl: string | null = null;
    let logText = "";

    try {
      logText = await Bun.file(this.localPath).text();
      publicUrl = await uploadReportText(this.r2Key, logText);
      console.log(`Report uploaded → ${publicUrl}`);
      console.log(`Local report → ${this.localPath}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Report upload failed (local copy kept): ${message}`);
      console.error(`Local report → ${this.localPath}`);
      try {
        appendFileSync(
          this.localPath,
          formatLine("ERROR", [`R2 upload failed: ${message}`]),
          "utf8",
        );
        logText = await Bun.file(this.localPath).text();
      } catch {
        // ignore
      }
    }

    if (this.serviceRunId) {
      try {
        await finishServiceRun(this.serviceRunId, {
          outcome,
          logContent: logText,
          r2Url: publicUrl,
          lineCount: this.lineCount,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Failed to persist service run log: ${message}`);
      }
    } else {
      console.warn(
        `No SERVICE_RUN_ID — log saved locally only (${reportKindToServiceType(this.kind)})`,
      );
    }

    return publicUrl;
  }
}

/**
 * Runs `fn` with console teed into a report file, always uploading to R2
 * when the function settles (resolve, reject, or SIGINT/SIGTERM).
 */
export async function withRunReport<T>(
  kind: ReportKind,
  fn: () => Promise<T>,
  serviceRunId?: string | null,
): Promise<T> {
  const report = RunReport.start(kind, serviceRunId);
  let outcome: "success" | "failed" = "success";
  let settling = false;

  const onSigint = () => {
    if (settling) return;
    settling = true;
    console.error("Received SIGINT; flushing report…");
    void report.finish("failed").finally(() => process.exit(130));
  };
  const onSigterm = () => {
    if (settling) return;
    settling = true;
    console.error("Received SIGTERM; flushing report…");
    void report.finish("failed").finally(() => process.exit(143));
  };

  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  try {
    return await fn();
  } catch (err) {
    outcome = "failed";
    console.error(err instanceof Error ? err : String(err));
    throw err;
  } finally {
    settling = true;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    await report.finish(outcome);
  }
}

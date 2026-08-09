import { S3Client } from "bun";
import { createHash } from "node:crypto";
import { loadEnv, type AppEnv } from "./env";

function createR2Client(env: AppEnv = loadEnv()): S3Client {
  return new S3Client({
    accessKeyId: env.r2AccessKeyId,
    secretAccessKey: env.r2SecretAccessKey,
    bucket: env.r2Bucket,
    endpoint: `https://${env.r2AccountId}.r2.cloudflarestorage.com`,
  });
}

function publicUrlFor(env: AppEnv, key: string): string {
  return `${env.r2PublicUrl}/${key}`;
}

/**
 * Upload cleaned job HTML to R2 under `{companySlug}/{hash}.html`.
 * Returns the public URL stored in `scraped_jobs.html`.
 */
export async function uploadJobHtml(
  companySlug: string,
  scrapeUrl: string,
  html: string,
): Promise<string> {
  const env = loadEnv();
  const s3 = createR2Client(env);

  const safeSlug = companySlug
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  const hash = createHash("sha256").update(scrapeUrl).digest("hex").slice(0, 24);
  const key = `${safeSlug}/${hash}.html`;

  await s3.write(key, html, {
    type: "text/html; charset=utf-8",
  });

  return publicUrlFor(env, key);
}

/**
 * Upload a plain-text run report to R2.
 * Expected key shape: `reports/{DD-MM-YY}/jobs-{time}.txt`
 * or `reports/{DD-MM-YY}/job-listing-{time}.txt`.
 */
export async function uploadReportText(
  key: string,
  text: string,
): Promise<string> {
  const env = loadEnv();
  const s3 = createR2Client(env);

  await s3.write(key, text, {
    type: "text/plain; charset=utf-8",
  });

  return publicUrlFor(env, key);
}

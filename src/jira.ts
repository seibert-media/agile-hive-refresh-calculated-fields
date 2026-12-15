import type { APIResponse, BrowserContext } from "playwright";

const defaultRetryAfterSeconds = 60;

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(response: APIResponse) {
  const retryAfter = Number(response.headers()["retry-after"]);
  const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : defaultRetryAfterSeconds;
  return seconds * 1000;
}

interface JiraRequest {
  method?: "GET" | "POST";
  data?: unknown;
  /** Answers these statuses with undefined instead of an error, e.g. 404 for a missing project property. */
  allowedStatuses?: number[];
}

/** Calls the Jira REST API with the session of the logged-in user, so no API token is needed. */
export async function requestJson<T>(context: BrowserContext, url: URL, { method = "GET", data, allowedStatuses = [] }: JiraRequest = {}) {
  for (;;) {
    // Jira rejects writes with the session cookie of the browser without this header as cross-site request forgery
    const headers = { "X-Atlassian-Token": "no-check", Origin: url.origin };
    const response = await context.request.fetch(url.href, { method, data, headers });
    const status = response.status();
    if (status === 429) {
      const waitMs = retryAfterMs(response);
      const waitSeconds = waitMs / 1000;
      console.warn(`Rate limited by ${url.pathname}, waiting ${waitSeconds} s`);
      await sleep(waitMs);
      continue;
    }
    if (allowedStatuses.includes(status)) {
      return undefined;
    }
    if (!response.ok()) {
      const body = await response.text();
      throw new Error(`${method} ${url.pathname} failed with HTTP ${status}: ${body}`);
    }
    if (status === 204) {
      return undefined;
    }
    return (await response.json()) as T;
  }
}

interface PageOf<T> {
  values: T[];
  isLast: boolean;
}

/** Reads all pages of a REST resource that pages with startAt and isLast. */
export async function requestAllValues<T>(context: BrowserContext, url: URL) {
  const values: T[] = [];
  for (let startAt = 0, isLast = false; !isLast; startAt = values.length) {
    const pageUrl = new URL(url);
    pageUrl.searchParams.set("startAt", String(startAt));
    const page = await requestJson<PageOf<T>>(context, pageUrl);
    values.push(...(page?.values ?? []));
    isLast = !page || page.isLast || page.values.length === 0;
  }
  return values;
}

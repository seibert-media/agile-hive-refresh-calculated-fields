/**
 * Refreshes the calculated Agile Hive fields of all work items after the app migration by opening each work item in the Jira issue view,
 * which runs the calculation of the fields.
 *
 * @see ../README.md
 */
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { isSea } from "node:sea";
import { parseArgs } from "node:util";
import { intro, log, note, outro, progress, type ProgressResult, spinner } from "@clack/prompts";
import { type BrowserContext, chromium, type Page } from "playwright";
import { requestJson, sleep } from "./jira.ts";
import { addCalculatedFieldsToScreens, calculatedFields, type ScreensResult, screensNotice } from "./screens.ts";

/** More views at the same time raise the risk of rate limits, which affect all users of the site. */
const maxParallelViews = 5;

const command = isSea() ? path.basename(process.execPath) : "npm start --";

const usage = `Usage: ${command} --site <site URL> [--parallel <views>] [--delay <seconds>] [--profile <dir>] [--progress <file>] [--browser <browser>] [--dry-run]

  --site      URL of the cloud site, e.g. https://example.atlassian.net
  --parallel  number of work items opened at the same time, 1 to ${maxParallelViews}, defaults to 4
  --delay     seconds to wait in each view before opening the next work item, defaults to 1
  --profile   browser profile directory that keeps the login, defaults to .browser-profile
  --progress  file listing the refreshed work items, which are skipped when running the script again,
              defaults to progress-<site host>.txt
  --browser   chromium installed by Playwright, or the installed chrome or msedge, defaults to chromium,
              or chrome in the single executable application
  --dry-run   searches the work items, but neither adds fields to screens nor opens work items or writes the progress,
              and simulates refreshing the work items instead, assuming all calculated fields are on the screens`;

/** Time a simulated view takes in a dry run, in milliseconds. */
const dryRunViewMs = { min: 1, max: 5 };

/**
 * Work items of higher layers aggregate the calculated values of their children, e.g. PI Involvement and Estimated Completion Date,
 * so each step needs the values of the previous steps to be refreshed first.
 */
export const layerSteps: readonly (readonly string[])[] = [["team", "sharedService"], ["program"], ["largeSolution"], ["portfolio"]];

/** Names of the calculated fields in the issue view, which show a skeleton until their value is calculated. */
export const calculatedFieldNames = Object.values(calculatedFields);

/** The calculation of a field times out after 25 seconds, so the view waits a bit longer before giving up. */
const calculationTimeoutMs = 30_000;
/** Time for the issue view to show the fields, before a work item counts as having no calculated fields on its screen. */
const fieldsShownTimeoutMs = 15_000;
const pollIntervalMs = 500;
const loginTimeoutMs = 10 * 60_000;
const loginPollIntervalMs = 2000;
const searchPageSize = 1000;
const backoffBaseMs = 60_000;
/** Caps the pause at 8 minutes, as longer pauses hardly help the rate limits to recover. */
const maxBackoffLevel = 4;
/** Share of the pause added at random per view. */
const backoffJitter = 0.25;
const maxViewAttempts = 5;
/** Summary heading of the issue view, in the current and the previous layout of Jira. */
const summarySelector = '[data-testid="work.item.summary.heading"], [data-testid="issue.views.issue-base.foundation.summary.heading"]';

export interface Options {
  site: URL;
  parallel: number;
  delayMs: number;
  profile: string;
  progress: string;
  browser: Browser;
  dryRun: boolean;
}

export const browsers = ["chromium", "chrome", "msedge"] as const;
export type Browser = (typeof browsers)[number];

function isBrowser(value: string): value is Browser {
  return browsers.some((browser) => browser === value);
}

/**
 * Returns undefined when the usage is requested with --help.
 * The single executable application cannot install the Chromium of Playwright, so it defaults to an installed browser.
 */
export function parseOptions(args: string[], defaultBrowser: Browser = "chromium"): Options | undefined {
  const { values } = parseArgs({
    args,
    options: {
      site: { type: "string" },
      parallel: { type: "string", default: "4" },
      delay: { type: "string", default: "1" },
      profile: { type: "string", default: ".browser-profile" },
      progress: { type: "string" },
      browser: { type: "string", default: defaultBrowser },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    return undefined;
  }
  if (!values.site) {
    throw new Error(usage);
  }
  const site = new URL(values.site);
  const parallel = Number(values.parallel);
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > maxParallelViews) {
    throw new Error(`--parallel must be between 1 and ${maxParallelViews}\n\n${usage}`);
  }
  const delaySeconds = Number(values.delay);
  if (!Number.isFinite(delaySeconds) || delaySeconds < 0) {
    throw new Error(`--delay must be a number of seconds\n\n${usage}`);
  }
  const browser = values.browser;
  if (!isBrowser(browser)) {
    const names = browsers.join(", ");
    throw new Error(`--browser must be one of ${names}\n\n${usage}`);
  }
  return {
    site: new URL(site.origin),
    parallel,
    delayMs: delaySeconds * 1000,
    profile: values.profile,
    progress: values.progress ?? `progress-${site.host}.txt`,
    browser,
    dryRun: values["dry-run"],
  };
}

/** Orders the newest work items first, as they are the most likely to be in use, so their values are shown first. */
export function layerJql(layers: readonly string[]) {
  const values = layers.map((layer) => `"${layer}"`).join(", ");
  return `"project.agileHiveSafeLayer" IN (${values}) AND worktype IN standardWorkTypes() ORDER BY created DESC, key DESC`;
}

/** Search of the Jira work item navigator, which lists the work items of the layer. */
export function searchUrl(site: URL, jql: string) {
  const url = new URL("/issues/", site);
  url.searchParams.set("jql", jql);
  return url;
}

async function readProgress(file: string) {
  try {
    const content = await readFile(file, "utf8");
    return new Set(content.split("\n").filter(Boolean));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new Set<string>();
    }
    throw error;
  }
}

interface SearchPage {
  issues: { key: string }[];
  nextPageToken?: string;
}

async function searchKeys(context: BrowserContext, site: URL, jql: string) {
  const keys: string[] = [];
  let nextPageToken: string | undefined;
  do {
    const url = new URL("/rest/api/3/search/jql", site);
    url.searchParams.set("jql", jql);
    url.searchParams.set("fields", "key");
    url.searchParams.set("maxResults", String(searchPageSize));
    if (nextPageToken) {
      url.searchParams.set("nextPageToken", nextPageToken);
    }
    const page = await requestJson<SearchPage>(context, url);
    const pageKeys = page?.issues.map(({ key }) => key) ?? [];
    keys.push(...pageKeys);
    nextPageToken = page?.nextPageToken;
  } while (nextPageToken);
  return keys;
}

interface User {
  displayName: string;
}

async function loggedInUser(context: BrowserContext, site: URL) {
  const url = new URL("/rest/api/3/myself", site);
  const response = await context.request.get(url.href);
  if (!response.ok()) {
    return undefined;
  }
  return (await response.json()) as User;
}

/**
 * Checks the login with the REST API, as Jira first loads the site URL before it redirects to the login,
 * and answers searches without login with no work items instead of an error.
 */
async function login(context: BrowserContext, page: Page, site: URL, onWaiting: () => void) {
  let user = await loggedInUser(context, site);
  if (!user) {
    await page.goto(site.href);
    onWaiting();
    const deadline = Date.now() + loginTimeoutMs;
    while (!user) {
      if (Date.now() > deadline) {
        throw new Error("Not logged in to Jira in time, run the script again to log in.");
      }
      await sleep(loginPollIntervalMs);
      user = await loggedInUser(context, site);
    }
  }
  return user;
}

interface FieldState {
  /** Calculated fields shown in the issue view. */
  shown: number;
  /** Skeletons the calculated fields show while their value is calculated. */
  loading: number;
}

/**
 * Runs in the browser. A skeleton is an empty box of 2rem height with the background of the design token `color.background.accent.gray.subtlest`,
 * as rendered by the field views of Agile Hive, while Jira shows the field names as labels next to the values.
 * Labels are compared by their own text, as Jira adds badges to them, e.g. the environment of an app installed from a staging or development environment.
 */
function readFieldState(fieldNames: string[]): FieldState {
  const probe = document.createElement("div");
  probe.style.backgroundColor = "var(--ds-background-accent-gray-subtlest)";
  document.body.append(probe);
  const skeletonColor = getComputedStyle(probe).backgroundColor;
  probe.remove();
  const skeletonHeight = parseFloat(getComputedStyle(document.documentElement).fontSize) * 2;
  const elements = [...document.querySelectorAll<HTMLElement>("body *")];
  const ownText = (element: HTMLElement) =>
    [...element.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent)
      .join("")
      .trim();
  const shown = elements.filter((element) => fieldNames.includes(ownText(element))).length;
  const loading = elements.filter(
    (element) =>
      element.childElementCount === 0 &&
      element.textContent.trim() === "" &&
      element.offsetHeight === skeletonHeight &&
      getComputedStyle(element).backgroundColor === skeletonColor,
  ).length;
  return { shown, loading };
}

type ViewResult = "refreshed" | "noFields" | "timedOut" | "rateLimited";

/** Opens the issue view and waits until the calculated fields show their values instead of skeletons. */
async function openWorkItem(page: Page, site: URL, key: string): Promise<ViewResult> {
  const url = new URL(`/browse/${key}`, site);
  const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: calculationTimeoutMs });
  if (response?.status() === 429) {
    return "rateLimited";
  }
  await page.waitForSelector(summarySelector, { timeout: calculationTimeoutMs });
  const start = Date.now();
  for (let elapsedMs = 0; elapsedMs <= calculationTimeoutMs; elapsedMs = Date.now() - start) {
    const state = await page.evaluate(readFieldState, calculatedFieldNames);
    if (state.shown > 0 && state.loading === 0) {
      return "refreshed";
    }
    if (state.shown === 0 && elapsedMs > fieldsShownTimeoutMs) {
      return "noFields";
    }
    await sleep(pollIntervalMs);
  }
  return "timedOut";
}

/** Doubles the pause with each timeout in a row, as further timeouts show the rate limits have not recovered yet. */
export function backoffMs(level: number) {
  return backoffBaseMs * 2 ** (Math.min(level, maxBackoffLevel) - 1);
}

/** Spreads the views over a quarter of the pause after it ended, so they don't all hit the rate limits at once again. */
export function jitterMs(pauseMs: number, random: number) {
  return pauseMs * backoffJitter * random;
}

interface RunState {
  /** Work items of all layers to refresh in this run. */
  total: number;
  done: number;
  refreshed: number;
  noFields: string[];
  failed: string[];
  /** Timeouts in a row of all views, reset by the next refreshed work item. */
  backoffLevel: number;
  /** All views pause until then, as a timeout in one view shows the rate limits affect all of them. */
  pausedUntil: number;
  pauseMs: number;
}

export function progressText(done: number, total: number) {
  const ratio = total === 0 ? 1 : done / total;
  const percent = Math.floor(ratio * 100);
  return `${done}/${total} ${percent}%`;
}

/** Extrapolates the throughput of this run so far, which includes the waits for retries, to the remaining work items. */
export function estimateRemainingMs(done: number, total: number, elapsedMs: number) {
  if (done === 0) {
    return undefined;
  }
  const remaining = total - done;
  return (elapsedMs / done) * remaining;
}

export function formatDuration(ms: number) {
  const totalMinutes = Math.ceil(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return `${minutes} min`;
  }
  const paddedMinutes = String(minutes).padStart(2, "0");
  return `${hours} h ${paddedMinutes} min`;
}

interface Reporter {
  update(): void;
  step(message: string): void;
  warn(message: string): void;
  finish(message: string): void;
}

/**
 * Shows the progress bar of clack below the log. A clack progress bar redraws itself in place,
 * so it is cleared for each log message and shown again afterwards with the same progress.
 */
function createReporter(state: RunState): Reporter {
  const start = Date.now();
  let bar: ProgressResult | undefined;
  let shownDone = 0;
  function message() {
    const elapsedMs = Date.now() - start;
    const remainingMs = estimateRemainingMs(state.done, state.total, elapsedMs);
    const remaining = remainingMs === undefined ? "estimating" : formatDuration(remainingMs);
    const count = progressText(state.done, state.total);
    return `${count}, ${remaining} remaining`;
  }
  function show() {
    bar = progress({ max: Math.max(state.total, 1), style: "block", size: 30, withGuide: false });
    const text = message();
    bar.start(text);
    bar.advance(state.done, text);
    shownDone = state.done;
  }
  function between(write: () => void) {
    bar?.clear();
    write();
    show();
  }
  return {
    update() {
      if (!bar) {
        show();
        return;
      }
      const text = message();
      bar.advance(state.done - shownDone, text);
      shownDone = state.done;
    },
    step(text) {
      between(() => log.step(text));
    },
    warn(text) {
      between(() => log.warn(text));
    },
    finish(text) {
      bar?.clear();
      bar = undefined;
      log.success(text);
    },
  };
}

/** Opens a work item in the view of the given worker and waits for its calculated fields. */
type WorkItemOpener = (key: string, worker: number) => Promise<ViewResult>;

async function simulateWorkItem(): Promise<ViewResult> {
  const durationMs = dryRunViewMs.min + Math.random() * (dryRunViewMs.max - dryRunViewMs.min);
  await sleep(durationMs);
  return "refreshed";
}

interface LayerStep {
  label: string;
  jql: string;
  keys: string[];
}

async function refreshKeys(open: WorkItemOpener, options: Options, { label, jql, keys }: LayerStep, state: RunState, reporter: Reporter) {
  const queue = [...keys];
  const attempts = new Map<string, number>();
  const layerSearchUrl = searchUrl(options.site, jql);
  reporter.step(`Refreshing layer ${label}\n${layerSearchUrl.href}`);

  /** The views wait for the shared pause, each with its own jitter, so they start again one after the other. */
  async function waitForPause() {
    const remainingMs = state.pausedUntil - Date.now();
    if (remainingMs > 0) {
      const jitter = jitterMs(state.pauseMs, Math.random());
      await sleep(remainingMs + jitter);
    }
  }

  /**
   * Pauses all views and queues the work item again within its layer, so the next layer aggregates complete values of its children.
   * Timeouts during a pause stem from the views started before it, so they don't double the pause again.
   */
  function pauseAndRetry(key: string, message: string) {
    if (Date.now() >= state.pausedUntil) {
      state.backoffLevel++;
      state.pauseMs = backoffMs(state.backoffLevel);
      state.pausedUntil = Date.now() + state.pauseMs;
      const pause = formatDuration(state.pauseMs);
      const pausedUntil = new Date(state.pausedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      reporter.warn(`${message}, pausing all views for ${pause} until ${pausedUntil}`);
    }
    queue.push(key);
  }

  const workers = Array.from({ length: options.parallel }, async (_, worker) => {
    for (let key = queue.shift(); key; key = queue.shift()) {
      await waitForPause();
      let result: ViewResult;
      try {
        result = await open(key, worker);
      } catch (error) {
        // Playwright appends its call log to the message in further lines
        const message = error instanceof Error ? error.message.split("\n")[0] : error;
        reporter.warn(`Failed to open ${key}: ${message}`);
        result = "timedOut";
      }
      if (result === "rateLimited") {
        pauseAndRetry(key, `Rate limited when opening ${key}`);
        continue;
      }
      const attempt = attempts.get(key) ?? 1;
      if (result === "timedOut" && attempt < maxViewAttempts) {
        attempts.set(key, attempt + 1);
        pauseAndRetry(key, `Fields of ${key} still loading after attempt ${attempt} of ${maxViewAttempts}`);
        continue;
      }
      if (result === "refreshed") {
        state.backoffLevel = 0;
        state.refreshed++;
        if (!options.dryRun) {
          await appendFile(options.progress, `${key}\n`);
        }
      } else if (result === "noFields") {
        state.noFields.push(key);
      } else {
        state.failed.push(key);
      }
      state.done++;
      reporter.update();
      if (!options.dryRun) {
        await sleep(options.delayMs);
      }
    }
  });
  await Promise.all(workers);
}

function printScreenChanges({ checkedScreens, changes, skippedProjects }: ScreensResult) {
  const added = changes.reduce((sum, { fieldNames }) => sum + fieldNames.length, 0);
  for (const { screenName, fieldNames, configurationUrl } of changes) {
    const names = fieldNames.join(", ");
    log.step(`${screenName}: added ${names}\n${configurationUrl.href}`);
  }
  if (skippedProjects.length > 0) {
    const keys = skippedProjects.join(", ");
    log.warn(`Skipped the team-managed projects ${keys}, as they have no screens`);
  }
  return `Added ${added} calculated fields, checked ${checkedScreens} view screens`;
}

export async function main(args: string[], defaultBrowser?: Browser) {
  const options = parseOptions(args, defaultBrowser);
  if (!options) {
    log.message(usage);
    return;
  }
  const refreshedKeys = await readProgress(options.progress);
  intro(`Refresh calculated fields on ${options.site.host}`);
  if (options.dryRun) {
    log.warn("Dry run: assuming the calculated fields are on the screens, simulating the work items without opening them");
  }
  // the Chromium of Playwright has no channel
  const channel = options.browser === "chromium" ? undefined : options.browser;
  const context = await chromium.launchPersistentContext(options.profile, { headless: false, channel });
  try {
    const [firstPage = await context.newPage()] = context.pages();
    const loginSpinner = spinner();
    loginSpinner.start("Checking the login");
    const user = await login(context, firstPage, options.site, () => {
      loginSpinner.message("Log in to Jira in the browser window, the script continues afterwards");
    });
    loginSpinner.stop(`Logged in as ${user.displayName}`);

    let open: WorkItemOpener = simulateWorkItem;
    if (!options.dryRun) {
      log.info(screensNotice);
      const screensSpinner = spinner();
      screensSpinner.start("Adding the calculated fields to the view screens");
      const screens = await addCalculatedFieldsToScreens(context, options.site);
      screensSpinner.stop("Checked the view screens");
      const screensSummary = printScreenChanges(screens);
      log.success(screensSummary);
      const otherPages = await Promise.all(Array.from({ length: options.parallel - 1 }, () => context.newPage()));
      const pages = [firstPage, ...otherPages];
      open = (key, worker) => openWorkItem(pages[worker] ?? firstPage, options.site, key);
    }

    // searches all layers first, so the estimation covers the whole run
    const searchSpinner = spinner();
    searchSpinner.start("Searching the work items");
    const steps: LayerStep[] = [];
    const layerLines: string[] = [];
    for (const layers of layerSteps) {
      const label = layers.join(", ");
      searchSpinner.message(`Searching the work items of layer ${label}`);
      const jql = layerJql(layers);
      const allKeys = await searchKeys(context, options.site, jql);
      const keys = allKeys.filter((key) => !refreshedKeys.has(key));
      const skipped = allKeys.length - keys.length;
      layerLines.push(`${label}: ${keys.length} to refresh, ${skipped} already refreshed`);
      steps.push({ label, jql, keys });
    }
    const total = steps.reduce((sum, { keys }) => sum + keys.length, 0);
    searchSpinner.stop(`Found ${total} work items to refresh`);
    note(layerLines.join("\n"), "Work items per layer");

    const state: RunState = { total, done: 0, refreshed: 0, noFields: [], failed: [], backoffLevel: 0, pausedUntil: 0, pauseMs: 0 };
    const reporter = createReporter(state);
    for (const step of steps) {
      if (step.keys.length > 0) {
        await refreshKeys(open, options, step, state, reporter);
      }
    }
    const summary = options.dryRun
      ? `Dry run: would have refreshed ${state.refreshed} work items`
      : `Refreshed ${state.refreshed} work items, progress in ${options.progress}`;
    reporter.finish(summary);
    if (state.noFields.length > 0) {
      const noFieldKeys = state.noFields.join(", ");
      log.warn(`No calculated fields shown in the issue view: ${noFieldKeys}. Add the fields to the screens to refresh them.`);
    }
    if (state.failed.length > 0) {
      const failedKeys = state.failed.join(", ");
      log.warn(`Timed out or failed: ${failedKeys}. Run the script again to retry them.`);
    }
    outro(options.dryRun ? "Dry run finished" : "Done");
  } finally {
    await context.close();
  }
}

export async function run(defaultBrowser?: Browser) {
  try {
    const args = process.argv.slice(2);
    await main(args, defaultBrowser);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error(message);
    process.exitCode = 1;
  }
}

// not awaited, so the script also bundles into the CommonJS of the single executable application
if (import.meta.main) {
  void run();
}

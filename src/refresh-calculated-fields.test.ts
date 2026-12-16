import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  backoffMs,
  jitterMs,
  estimateRemainingMs,
  formatDuration,
  layerJql,
  layerSteps,
  parseOptions,
  progressText,
  searchUrl,
} from "./refresh-calculated-fields.ts";

describe("parseOptions", () => {
  it("uses the defaults with only the site", () => {
    const options = parseOptions(["--site", "https://example.atlassian.net/jira/your-work"]);

    assert.deepEqual(options, {
      site: new URL("https://example.atlassian.net"),
      parallel: 4,
      delayMs: 1000,
      profile: ".browser-profile",
      progress: "progress-example.atlassian.net.txt",
      browser: "chromium",
      dryRun: false,
    });
  });

  it("takes the given values", () => {
    const options = parseOptions([
      "--site",
      "https://example.atlassian.net",
      "--parallel",
      "5",
      "--delay",
      "0.5",
      "--profile",
      "profile",
      "--progress",
      "progress.txt",
      "--browser",
      "msedge",
      "--dry-run",
    ]);

    assert.deepEqual(options, {
      site: new URL("https://example.atlassian.net"),
      parallel: 5,
      delayMs: 500,
      profile: "profile",
      progress: "progress.txt",
      browser: "msedge",
      dryRun: true,
    });
  });

  it("requests the usage with --help", () => {
    const options = parseOptions(["--help"]);

    assert.equal(options, undefined);
  });

  it("rejects a missing site", () => {
    const call = () => parseOptions([]);

    assert.throws(call, /Usage:/);
  });

  for (const parallel of ["0", "6", "2.5", "x"]) {
    it(`rejects ${parallel} parallel views`, () => {
      const call = () => parseOptions(["--site", "https://example.atlassian.net", "--parallel", parallel]);

      assert.throws(call, /--parallel must be between 1 and 5/);
    });
  }

  it("defaults to the given browser", () => {
    const options = parseOptions(["--site", "https://example.atlassian.net"], "chrome");

    assert.equal(options?.browser, "chrome");
  });

  it("rejects an unknown browser", () => {
    const call = () => parseOptions(["--site", "https://example.atlassian.net", "--browser", "firefox"]);

    assert.throws(call, /--browser must be one of chromium, chrome, msedge/);
  });

  it("rejects a negative delay", () => {
    const call = () => parseOptions(["--site", "https://example.atlassian.net", "--delay=-1"]);

    assert.throws(call, /--delay must be a number of seconds/);
  });
});

describe("layerSteps", () => {
  it("refreshes the children before the layers that aggregate their values", () => {
    const jqls = layerSteps.map((layers) => layerJql(layers));

    assert.deepEqual(jqls, [
      `"project.agileHiveSafeLayer" IN ("team", "sharedService") AND worktype IN standardWorkTypes() ORDER BY created DESC, key DESC`,
      `"project.agileHiveSafeLayer" IN ("program") AND worktype IN standardWorkTypes() ORDER BY created DESC, key DESC`,
      `"project.agileHiveSafeLayer" IN ("largeSolution") AND worktype IN standardWorkTypes() ORDER BY created DESC, key DESC`,
      `"project.agileHiveSafeLayer" IN ("portfolio") AND worktype IN standardWorkTypes() ORDER BY created DESC, key DESC`,
    ]);
  });
});

describe("progressText", () => {
  it("shows the done work items and their share", () => {
    const text = progressText(1, 3);

    assert.equal(text, "1/3 33%");
  });

  it("shows all done without work items", () => {
    const text = progressText(0, 0);

    assert.equal(text, "0/0 100%");
  });
});

describe("estimateRemainingMs", () => {
  it("extrapolates the time per done work item to the remaining ones", () => {
    const remainingMs = estimateRemainingMs(10, 40, 60_000);

    assert.equal(remainingMs, 180_000);
  });

  it("cannot estimate before the first work item is done", () => {
    const remainingMs = estimateRemainingMs(0, 40, 60_000);

    assert.equal(remainingMs, undefined);
  });
});

describe("formatDuration", () => {
  it("rounds up to minutes", () => {
    const duration = formatDuration(61_000);

    assert.equal(duration, "2 min");
  });

  it("shows hours with padded minutes", () => {
    const duration = formatDuration((2 * 60 + 5) * 60_000);

    assert.equal(duration, "2 h 05 min");
  });
});

describe("backoffMs", () => {
  it("doubles the pause with each timeout in a row up to 8 minutes", () => {
    const pauses = [1, 2, 3, 4, 5].map((level) => backoffMs(level));

    assert.deepEqual(pauses, [60_000, 120_000, 240_000, 480_000, 480_000]);
  });
});

describe("jitterMs", () => {
  it("adds up to a quarter of the pause", () => {
    const jitters = [0, 0.5, 1].map((random) => jitterMs(120_000, random));

    assert.deepEqual(jitters, [0, 15_000, 30_000]);
  });
});

describe("searchUrl", () => {
  it("links the search of the work items of a layer", () => {
    const url = searchUrl(new URL("https://example.atlassian.net"), layerJql(["program"]));

    assert.equal(
      url.href,
      "https://example.atlassian.net/issues/?jql=%22project.agileHiveSafeLayer%22+IN+%28%22program%22%29+AND+worktype+IN+standardWorkTypes%28%29+ORDER+BY+created+DESC%2C+key+DESC",
    );
  });
});

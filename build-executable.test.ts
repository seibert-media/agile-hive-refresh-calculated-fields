import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { currentTarget, executableName, parseTargets } from "./build-executable.ts";

describe("parseTargets", () => {
  it("defaults to the current platform", () => {
    const buildTargets = parseTargets([]);

    assert.deepEqual(buildTargets, [currentTarget()]);
  });

  it("takes comma separated targets", () => {
    const buildTargets = parseTargets(["--target", "linux-x64, win-x64"]);

    assert.deepEqual(buildTargets, ["linux-x64", "win-x64"]);
  });

  it("rejects an unknown target", () => {
    const call = () => parseTargets(["--target", "linux-x64,solaris-sparc"]);

    assert.throws(call, /Unknown targets solaris-sparc/);
  });
});

describe("executableName", () => {
  it("adds the extension of Windows executables", () => {
    const names = ["linux-x64", "win-x64"] as const;

    const executableNames = names.map((target) => executableName(target));

    assert.deepEqual(executableNames, ["refresh-calculated-fields-linux-x64", "refresh-calculated-fields-win-x64.exe"]);
  });
});

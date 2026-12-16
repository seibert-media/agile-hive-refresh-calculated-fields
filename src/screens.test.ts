import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { calculatedFieldKeysOf, findCalculatedFields, organizationProjectsUrl, screenConfigurationUrl, type Field, type WorkType } from "./screens.ts";

const workType: WorkType = { id: "1", name: "Story", subtask: false };

describe("calculatedFieldKeysOf", () => {
  const cases: [string, Partial<WorkType>, string[]][] = [
    ["portfolio", { name: "Portfolio Epic" }, ["wsjf"]],
    ["largeSolution", { name: "Capability" }, ["wsjf", "pi-involvement"]],
    ["program", { name: "Feature" }, ["wsjf", "teams-involved", "pi-involvement", "estimated-completion-date"]],
    ["program", { name: "Objective" }, ["estimated-completion-date"]],
    ["program", { name: "PI Objective" }, ["estimated-completion-date"]],
    ["team", { name: "PI Objective" }, []],
    ["program", { name: "risk" }, ["risk-exposure", "risk-residual-exposure"]],
    ["team", { name: "Story" }, ["pi-involvement"]],
    ["team", { name: "Bug" }, ["pi-involvement"]],
    ["team", { name: "Milestone" }, []],
    ["team", { name: "Subtask", subtask: true }, []],
    ["sharedService", { name: "Story" }, ["estimated-completion-date"]],
    ["sharedService", { name: "Subtask", subtask: true }, []],
  ];
  for (const [layer, overrides, expected] of cases) {
    it(`gives ${overrides.name} in the layer ${layer} the fields ${expected.join(", ") || "none"}`, () => {
      const keys = calculatedFieldKeysOf(layer, { ...workType, ...overrides }, {});

      assert.deepEqual(keys, expected);
    });
  }

  it("takes the kind of the work type from the project property", () => {
    const keys = calculatedFieldKeysOf("program", { ...workType, id: "7", name: "PI Objective" }, { objective: "7" });

    assert.deepEqual(keys, ["estimated-completion-date"]);
  });
});

const calculatedKeys = ["wsjf", "risk-exposure", "risk-residual-exposure", "teams-involved", "pi-involvement", "estimated-completion-date"];
const appFields: Field[] = calculatedKeys.map((key, index) => ({ id: `customfield_${index}`, name: key, key: `app__STAGING__${key}` }));

describe("findCalculatedFields", () => {
  it("finds the fields by their key", () => {
    const fields = findCalculatedFields(appFields);

    assert.equal(fields.get("risk-exposure")?.id, "customfield_1");
    assert.equal(fields.get("risk-residual-exposure")?.id, "customfield_2");
  });

  it("ignores fields of other apps with the same key", () => {
    const fields = findCalculatedFields([...appFields, { id: "customfield_99", name: "WSJF", key: "other-app__wsjf" }]);

    assert.equal(fields.get("wsjf")?.id, "customfield_0");
  });

  it("rejects several installations of Agile Hive Cloud", () => {
    const otherInstallation = appFields.map((field) => ({ ...field, key: field.key.replace("STAGING", "DEVELOPMENT") }));

    const call = () => findCalculatedFields([...appFields, ...otherInstallation]);

    assert.throws(call, /found 2/);
  });

  it("rejects a site without Agile Hive Cloud", () => {
    const call = () => findCalculatedFields([]);

    assert.throws(call, /found 0/);
  });
});

describe("screenConfigurationUrl", () => {
  it("links the field configuration of the screen", () => {
    const url = screenConfigurationUrl(new URL("https://example.atlassian.net"), 10077);

    assert.equal(url.href, "https://example.atlassian.net/secure/admin/ConfigureFieldScreen.jspa?id=10077");
  });
});

describe("organizationProjectsUrl", () => {
  it("searches only the projects of the organization of Agile Hive Cloud", () => {
    const url = organizationProjectsUrl(new URL("https://example.atlassian.net"));

    assert.equal(url.searchParams.get("propertyQuery"), "[hive].hiveUid=default");
  });
});

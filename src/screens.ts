/**
 * Adds the calculated fields to the screens of the Agile Hive work items, as Jira only shows the fields on the screen of a work item,
 * and Agile Hive only calculates the shown fields. A migration from DC keeps the screens of DC, which lack the fields of Agile Hive Cloud.
 */
import type { BrowserContext } from "playwright";
import { requestAllValues, requestJson } from "./jira.ts";

/** Keys of the calculated fields in the manifest of Agile Hive Cloud with their names. */
export const calculatedFields: Readonly<Record<string, string>> = {
  wsjf: "WSJF Value",
  "risk-exposure": "Exposure",
  "risk-residual-exposure": "Residual Exposure",
  "teams-involved": "Involved Units",
  "pi-involvement": "PI Involvement",
  "estimated-completion-date": "Estimated Completion Date",
};

const riskFieldKeys = ["risk-exposure", "risk-residual-exposure"];

interface LayerFields {
  /** Fields of all work types without an own entry. */
  default: string[];
  /** Fields by the Agile Hive kind of the work type. */
  byKind: Record<string, string[]>;
}

/**
 * Same fields per layer and work type as the screens Agile Hive Cloud sets up. Shared services have no screens of Agile Hive Cloud,
 * but Agile Hive Cloud calculates the Estimated Completion Date of their work items, which the ART aggregates.
 * Subtasks have no calculated fields in any layer.
 */
const layerFields: Readonly<Record<string, LayerFields>> = {
  portfolio: { default: ["wsjf"], byKind: { milestone: [] } },
  largeSolution: { default: ["wsjf", "pi-involvement"], byKind: { objective: [], risk: riskFieldKeys, milestone: [] } },
  program: {
    default: ["wsjf", "teams-involved", "pi-involvement", "estimated-completion-date"],
    byKind: { objective: ["estimated-completion-date"], risk: riskFieldKeys, milestone: [] },
  },
  team: { default: ["pi-involvement"], byKind: { objective: [], risk: riskFieldKeys, milestone: [] } },
  sharedService: { default: ["estimated-completion-date"], byKind: {} },
};

/**
 * Kinds by the lower case names Agile Hive Cloud and Agile Hive DC give the work types, for projects without the kinds in their properties,
 * as after a migration from DC.
 */
const defaultKindNames: Readonly<Record<string, string>> = { objective: "objective", "pi objective": "objective", risk: "risk", milestone: "milestone" };

/** Work type IDs by their Agile Hive kind, as stored in the project property `issueTypes`, e.g. a migrated "PI Objective" as objective. */
export type WorkTypeKinds = Partial<Record<string, string>>;

export interface WorkType {
  id: string;
  name: string;
  subtask: boolean;
}

function kindOf(workType: WorkType, kinds: WorkTypeKinds) {
  const storedKind = Object.keys(kinds).find((kind) => kinds[kind] === workType.id);
  const name = workType.name.toLowerCase();
  return storedKind ?? defaultKindNames[name];
}

export function calculatedFieldKeysOf(layer: string, workType: WorkType, kinds: WorkTypeKinds) {
  const fields = layerFields[layer];
  if (!fields || workType.subtask) {
    return [];
  }
  const kind = kindOf(workType, kinds);
  const kindFields = kind === undefined ? undefined : fields.byKind[kind];
  return kindFields ?? fields.default;
}

export interface Field {
  id: string;
  name: string;
  key: string;
}

/**
 * Finds the calculated fields by their keys, which Forge prefixes with the app and its environment, e.g. `<app id>__wsjf`.
 * Only one installation of Agile Hive Cloud may provide all calculated fields, as other apps may use the same keys.
 */
export function findCalculatedFields(fields: Field[]) {
  const fieldsByPrefix = new Map<string, Map<string, Field>>();
  for (const field of fields) {
    for (const key of Object.keys(calculatedFields)) {
      const suffix = `__${key}`;
      if (field.key.endsWith(suffix)) {
        const prefix = field.key.slice(0, -suffix.length);
        const fieldsByKey = fieldsByPrefix.get(prefix) ?? new Map<string, Field>();
        fieldsByKey.set(key, field);
        fieldsByPrefix.set(prefix, fieldsByKey);
      }
    }
  }
  const keyCount = Object.keys(calculatedFields).length;
  const complete = [...fieldsByPrefix.values()].filter((fieldsByKey) => fieldsByKey.size === keyCount);
  const [fieldsByKey] = complete;
  if (!fieldsByKey || complete.length > 1) {
    throw new Error(`Expected the calculated fields of one installation of Agile Hive Cloud, found ${complete.length}.`);
  }
  return fieldsByKey;
}

interface Project {
  id: string;
  key: string;
  simplified: boolean;
  issueTypes: WorkType[];
}

/** Agile Hive Cloud has a single organization, whose projects have this UID in their project property `hive`. */
const organizationHiveUid = "default";

interface HiveProperty {
  value: { hiveUid?: string; layer?: string };
}

/** Searches only the projects of the organization of Agile Hive Cloud, the same way Agile Hive Cloud does. */
export function organizationProjectsUrl(site: URL) {
  const url = new URL("/rest/api/3/project/search", site);
  url.searchParams.set("expand", "issueTypes");
  url.searchParams.set("propertyQuery", `[hive].hiveUid=${organizationHiveUid}`);
  return url;
}

interface IssueTypeScreenSchemeProject {
  issueTypeScreenScheme: { id: string };
}

interface IssueTypeScreenSchemeMapping {
  issueTypeId: string;
  screenSchemeId: string;
}

interface ScreenScheme {
  screens: { default: number; view?: number };
}

interface Screen {
  id: number;
  name: string;
}

interface ScreenTab {
  id: number;
}

interface ScreenTabField {
  id: string;
}

export const screensNotice = `Agile Hive only calculates the fields shown in the issue view, so the script first adds the missing calculated fields
to the view screens of the Agile Hive projects, which needs a Jira administrator.
You may remove the fields from the screens again after the run.`;

/** Collects the calculated field keys per view screen of the work types in the Agile Hive projects. */
async function viewScreenFields(context: BrowserContext, site: URL) {
  const fieldKeysByScreen = new Map<number, Set<string>>();
  const skippedProjects: string[] = [];
  const mappingsByScheme = new Map<string, IssueTypeScreenSchemeMapping[]>();
  const screenSchemes = new Map<string, ScreenScheme>();
  const projectsUrl = organizationProjectsUrl(site);
  const projects = await requestAllValues<Project>(context, projectsUrl);
  for (const project of projects) {
    const propertyUrl = new URL(`/rest/api/3/project/${project.id}/properties/hive`, site);
    const property = await requestJson<HiveProperty>(context, propertyUrl, { allowedStatuses: [404] });
    const layer = property?.value.layer;
    if (!layer || property.value.hiveUid !== organizationHiveUid) {
      continue;
    }
    if (project.simplified) {
      skippedProjects.push(project.key);
      continue;
    }
    const kindsUrl = new URL(`/rest/api/3/project/${project.id}/properties/issueTypes`, site);
    const kindsProperty = await requestJson<{ value: WorkTypeKinds }>(context, kindsUrl, { allowedStatuses: [404] });
    const kinds = kindsProperty?.value ?? {};
    const schemeUrl = new URL(`/rest/api/3/issuetypescreenscheme/project?projectId=${project.id}`, site);
    const [schemeProject] = await requestAllValues<IssueTypeScreenSchemeProject>(context, schemeUrl);
    if (!schemeProject) {
      continue;
    }
    const schemeId = schemeProject.issueTypeScreenScheme.id;
    let mappings = mappingsByScheme.get(schemeId);
    if (!mappings) {
      const mappingsUrl = new URL(`/rest/api/3/issuetypescreenscheme/mapping?issueTypeScreenSchemeId=${schemeId}`, site);
      mappings = await requestAllValues<IssueTypeScreenSchemeMapping>(context, mappingsUrl);
      mappingsByScheme.set(schemeId, mappings);
    }
    for (const workType of project.issueTypes) {
      const fieldKeys = calculatedFieldKeysOf(layer, workType, kinds);
      if (fieldKeys.length === 0) {
        continue;
      }
      const mapping = mappings.find(({ issueTypeId }) => issueTypeId === workType.id) ?? mappings.find(({ issueTypeId }) => issueTypeId === "default");
      if (!mapping) {
        continue;
      }
      let screenScheme = screenSchemes.get(mapping.screenSchemeId);
      if (!screenScheme) {
        const screenSchemeUrl = new URL(`/rest/api/3/screenscheme?id=${mapping.screenSchemeId}`, site);
        [screenScheme] = await requestAllValues<ScreenScheme>(context, screenSchemeUrl);
        if (!screenScheme) {
          continue;
        }
        screenSchemes.set(mapping.screenSchemeId, screenScheme);
      }
      const screenId = screenScheme.screens.view ?? screenScheme.screens.default;
      const screenFieldKeys = fieldKeysByScreen.get(screenId) ?? new Set<string>();
      for (const key of fieldKeys) {
        screenFieldKeys.add(key);
      }
      fieldKeysByScreen.set(screenId, screenFieldKeys);
    }
  }
  return { fieldKeysByScreen, skippedProjects };
}

/** Adds the missing fields to the first tab of the screen, keeping fields that are already on any of its tabs. */
async function addMissingFields(context: BrowserContext, site: URL, screenId: number, fields: Field[]) {
  const tabsUrl = new URL(`/rest/api/3/screens/${screenId}/tabs`, site);
  const tabs = (await requestJson<ScreenTab[]>(context, tabsUrl)) ?? [];
  const [firstTab] = tabs;
  if (!firstTab) {
    return [];
  }
  const existingIds = new Set<string>();
  for (const tab of tabs) {
    const tabFieldsUrl = new URL(`/rest/api/3/screens/${screenId}/tabs/${tab.id}/fields`, site);
    const tabFields = (await requestJson<ScreenTabField[]>(context, tabFieldsUrl)) ?? [];
    for (const { id } of tabFields) {
      existingIds.add(id);
    }
  }
  const missing = fields.filter(({ id }) => !existingIds.has(id));
  const addUrl = new URL(`/rest/api/3/screens/${screenId}/tabs/${firstTab.id}/fields`, site);
  for (const field of missing) {
    await requestJson(context, addUrl, { method: "POST", data: { fieldId: field.id } });
  }
  return missing;
}

/** Page of the Jira administration that configures the fields of the screen. */
export function screenConfigurationUrl(site: URL, screenId: number) {
  return new URL(`/secure/admin/ConfigureFieldScreen.jspa?id=${screenId}`, site);
}

export interface ScreenChange {
  screenName: string;
  fieldNames: string[];
  configurationUrl: URL;
}

export interface ScreensResult {
  checkedScreens: number;
  changes: ScreenChange[];
  /** Keys of the team-managed projects, which have no screens. */
  skippedProjects: string[];
}

export async function addCalculatedFieldsToScreens(context: BrowserContext, site: URL): Promise<ScreensResult> {
  const fieldsUrl = new URL("/rest/api/3/field", site);
  const allFields = (await requestJson<Field[]>(context, fieldsUrl)) ?? [];
  const fieldsByKey = findCalculatedFields(allFields);
  const { fieldKeysByScreen, skippedProjects } = await viewScreenFields(context, site);
  const changes: ScreenChange[] = [];
  for (const [screenId, fieldKeys] of fieldKeysByScreen) {
    const fields = [...fieldKeys].map((key) => fieldsByKey.get(key)).filter((field) => field !== undefined);
    const missing = await addMissingFields(context, site, screenId, fields);
    if (missing.length > 0) {
      const screensUrl = new URL(`/rest/api/3/screens?id=${screenId}`, site);
      const [screen] = await requestAllValues<Screen>(context, screensUrl);
      const screenName = screen?.name ?? String(screenId);
      const fieldNames = missing.map(({ name }) => name);
      const configurationUrl = screenConfigurationUrl(site, screenId);
      changes.push({ screenName, fieldNames, configurationUrl });
    }
  }
  return { checkedScreens: fieldKeysByScreen.size, changes, skippedProjects };
}

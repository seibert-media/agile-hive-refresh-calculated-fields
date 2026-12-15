/**
 * Builds the refresh script into single executable applications, so customers can run it without installing Node.js and its dependencies.
 * Executables for other platforms are built from the official Node.js binaries of the same version, as the script is injected into them.
 *
 * @see https://nodejs.org/api/single-executable-applications.html
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { build, type Plugin } from "vite";

const outDir = "dist";
const bundleFile = path.join(outDir, "refresh-calculated-fields.cjs");
const nodeCacheDir = path.join(outDir, "node", process.version);
const nodeDistUrl = `https://nodejs.org/dist/${process.version}`;

/** Platforms as named by the Node.js downloads. */
export const targets = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win-arm64", "win-x64"] as const;
export type Target = (typeof targets)[number];

const usage = `Usage: npm run build:executable -- [--target <targets>]

  --target  comma separated platforms to build for, defaults to the current one: ${targets.join(", ")}`;

export function currentTarget() {
  const platform = process.platform === "win32" ? "win" : process.platform;
  return `${platform}-${process.arch}`;
}

function isTarget(value: string): value is Target {
  return targets.some((target) => target === value);
}

export function parseTargets(args: string[]) {
  const { values } = parseArgs({ args, options: { target: { type: "string", default: currentTarget() } } });
  const names = values.target.split(",").map((name) => name.trim());
  const unknown = names.filter((name) => !isTarget(name));
  if (unknown.length > 0) {
    const unknownNames = unknown.join(", ");
    throw new Error(`Unknown targets ${unknownNames}\n\n${usage}`);
  }
  return names.filter(isTarget);
}

export function executableName(target: Target) {
  const extension = target.startsWith("win-") ? ".exe" : "";
  return `refresh-calculated-fields-${target}${extension}`;
}

/** Files Playwright reads relative to its installation at runtime, which the executable doesn't have. */
const playwrightJsonFiles = ["package", "browsers"];
const playwrightJsonPattern = /require\(import_path\d*\.default\.join\(packageRoot, "(package|browsers)\.json"\)\)/g;

/** Inlines the JSON files of Playwright into the bundle, failing the build when Playwright changes how it reads them. */
function inlinePlaywrightJson(): Plugin {
  const inlined = new Set<string>();
  return {
    name: "inline-playwright-json",
    transform: {
      filter: { id: /playwright-core[\\/]lib[\\/].*\.js$/ },
      async handler(code, id) {
        const packageRoot = id.slice(0, id.lastIndexOf("/lib/"));
        const matches = [...code.matchAll(playwrightJsonPattern)];
        if (matches.length === 0) {
          return undefined;
        }
        let contents = code;
        for (const [call, name] of matches) {
          const json = await readFile(path.join(packageRoot, `${name}.json`), "utf8");
          contents = contents.replace(call, json);
          inlined.add(name ?? "");
        }
        return { code: contents, map: null };
      },
    },
    buildEnd() {
      const missing = playwrightJsonFiles.filter((name) => !inlined.has(name));
      if (missing.length > 0) {
        const files = missing.map((name) => `${name}.json`).join(", ");
        this.error(`Playwright no longer reads ${files} as expected, adapt the plugin inline-playwright-json`);
      }
    },
  };
}

const packageRootPattern = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/;

/**
 * Collects the notices that the license files of the bundled packages, which Vite collects, lack:
 * the NOTICE files of Apache 2.0 packages and the licenses of the code that packages like Playwright inline into their own bundles.
 */
function collectNotices(notices: Map<string, string>): Plugin {
  return {
    name: "collect-notices",
    async generateBundle(_options, bundle) {
      const moduleIds = Object.values(bundle).flatMap((output) => (output.type === "chunk" ? output.moduleIds : []));
      const candidates = moduleIds.flatMap((id) => {
        const packageRoot = packageRootPattern.exec(id)?.[1];
        const sidecar = { file: `${id}.LICENSE`, title: path.relative(packageRoot ?? "", id) };
        return packageRoot
          ? [{ file: path.join(packageRoot, "NOTICE"), title: "NOTICE" }, sidecar].map(({ file, title }) => ({
              file,
              title: `${path.basename(packageRoot)} - ${title}`,
            }))
          : [];
      });
      for (const { file, title } of candidates) {
        if (!notices.has(title) && (await exists(file))) {
          notices.set(title, await readFile(file, "utf8"));
        }
      }
    },
  };
}

async function exists(file: string) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function download(url: string) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Download of ${url} failed with HTTP ${response.status}`);
  }
  const body = await response.arrayBuffer();
  return Buffer.from(body);
}

/** Downloads a file of the Node.js release and verifies it against the checksums of the release. */
async function downloadVerified(file: string, checksums: string) {
  const fileUrl = `${nodeDistUrl}/${file}`;
  const content = await download(fileUrl);
  const hash = createHash("sha256").update(content).digest("hex");
  const expected = checksums.split("\n").find((line) => line.endsWith(`  ${file}`));
  if (!expected?.startsWith(hash)) {
    throw new Error(`Checksum of ${fileUrl} does not match the checksums of the release`);
  }
  return content;
}

/** Downloads the Node.js binary of the target in the version of the running Node.js, which must match the version that builds the executable. */
async function nodeBinary(target: Target) {
  if (target === currentTarget()) {
    return process.execPath;
  }
  const isWindows = target.startsWith("win-");
  const binary = isWindows ? path.join(nodeCacheDir, target, "node.exe") : path.join(nodeCacheDir, `node-${process.version}-${target}`, "bin", "node");
  if (await exists(binary)) {
    return binary;
  }
  await mkdir(path.join(nodeCacheDir, target), { recursive: true });
  const checksumsContent = await download(`${nodeDistUrl}/SHASUMS256.txt`);
  const checksums = checksumsContent.toString("utf8");
  if (isWindows) {
    const exe = await downloadVerified(`${target}/node.exe`, checksums);
    await writeFile(binary, exe);
    return binary;
  }
  const archiveName = `node-${process.version}-${target}.tar.gz`;
  const archive = await downloadVerified(archiveName, checksums);
  const archiveFile = path.join(nodeCacheDir, archiveName);
  await writeFile(archiveFile, archive);
  execFileSync("tar", ["-xzf", archiveFile, "-C", nodeCacheDir, `node-${process.version}-${target}/bin/node`], { stdio: "inherit" });
  return binary;
}

/** Combines the licenses of everything the executables contain, as their licenses require to pass them on with the executables. */
async function writeThirdPartyLicenses(notices: Map<string, string>) {
  const dependencies = await readFile(path.join(outDir, ".vite", "license.md"), "utf8");
  const nodeLicense = await download(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
  const sections = [...notices].map(([title, text]) => `## ${title}\n\n${text.trim()}`);
  const content = [
    "# Third-party licenses",
    "The executables contain Node.js and the bundled dependencies of the script, which are subject to the following licenses.",
    `## Node.js - ${process.version}\n\n${nodeLicense.toString("utf8").trim()}`,
    dependencies.replace(/^# Licenses\n/, "").trim(),
    ...sections,
  ];
  await writeFile(path.join(outDir, "THIRD-PARTY-LICENSES.md"), `${content.join("\n\n")}\n`);
}

async function buildExecutable(target: Target) {
  if (target.startsWith("darwin-") && process.platform !== "darwin") {
    throw new Error(`Build ${target} on macOS, as it needs to be signed with codesign`);
  }
  const executable = await nodeBinary(target);
  const output = path.join(outDir, executableName(target));
  const seaConfig = { main: bundleFile, output, executable, disableExperimentalSEAWarning: true };
  const seaConfigFile = path.join(outDir, `sea-config-${target}.json`);
  await writeFile(seaConfigFile, JSON.stringify(seaConfig, undefined, 2));
  execFileSync(process.execPath, ["--build-sea", seaConfigFile], { stdio: "inherit" });
  // macOS on Apple silicon only runs signed executables, and injecting the script breaks the signature of Node.js
  if (target.startsWith("darwin-")) {
    execFileSync("codesign", ["--sign", "-", "--force", output], { stdio: "inherit" });
  }
  console.log(`Built ${output}`);
}

async function buildExecutables(args: string[]) {
  const buildTargets = parseTargets(args);
  await mkdir(outDir, { recursive: true });
  const notices = new Map<string, string>();
  // bundles the script with all its dependencies, as the executable can't load modules from node_modules
  await build({
    configFile: false,
    logLevel: "error",
    plugins: [inlinePlaywrightJson(), collectNotices(notices)],
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: "src/single-executable.ts",
      outDir,
      emptyOutDir: false,
      target: "node24",
      minify: false,
      license: true,
      rolldownOptions: { output: { format: "cjs", entryFileNames: path.basename(bundleFile), codeSplitting: false } },
    },
  });
  await writeThirdPartyLicenses(notices);
  for (const target of buildTargets) {
    await buildExecutable(target);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  await buildExecutables(args);
}

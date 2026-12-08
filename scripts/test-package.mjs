import { execFileSync } from "node:child_process";
import console from "node:console";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import process from "node:process";

import {
  checkDocumentation,
  convexHost,
  writeHost,
} from "./check-documentation.mjs";

// Fails when the npm tarball lacks a file agents and consumers rely on, ships a file
// that must stay out, or when llms.txt or README.md links something the tarball does
// not hold. Then it builds, packs and installs the package in a temporary consumer,
// runs the docs contract (check-documentation.mjs) on what was installed, type-checks
// every README `ts` example in a stub Convex host, and runs the README test example
// under Vitest. check-package-contents.sh covers the dist file list after a build.

const REQUIRED = new Set([
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "llms.txt",
  "docs/API.md",
]);
// Anything else must live under these directories.
const SHIPPED_DIRECTORY = /^(dist|src)\//;
const TEST_FILE = /\.(test|spec)\.[^/]+$|(^|\/)__tests__\//;
const DOCS_DIRECTORY = "node_modules/@vllnt/convex-invitations/docs/";
const ECOSYSTEM_LINK = "](https://oss.vllnt.com/llms.txt)";
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** @typedef {{ exports: unknown, name: string, packageManager: string, repository: { url: string }, version: string }} Manifest */
const read = (/** @type {string} */ path) => readFileSync(path, "utf8");
/** @type {Manifest} */
const package_ = JSON.parse(read("package.json"));
const repository = package_.repository.url
  .replace(/^git\+/, "")
  .replace(/\.git$/, "");
const repositoryPattern = repository.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
const githubFile = new RegExp(
  `^${repositoryPattern}/(?:blob|tree)/[^/]+/([^?#]+)`,
);

/** @type {[{ files: { path: string }[] }]} */
const [{ files: entries }] = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }),
);
const packed = new Set(entries.map((entry) => entry.path));

/** @param {string} path */
function pathFailures(path) {
  if (TEST_FILE.test(path))
    return [`test or spec file in the tarball: ${path}`];
  return REQUIRED.has(path) || SHIPPED_DIRECTORY.test(path)
    ? []
    : [`file must not ship: ${path}`];
}

/** @param {string} document @param {string} target */
function linkFailures(document, target) {
  if (target.startsWith("#")) return [];
  if (SCHEME.test(target)) {
    const file = githubFile.exec(target)?.[1];
    return document === "llms.txt" && file !== undefined && packed.has(file)
      ? [
          `llms.txt links a shipped file by GitHub URL, use a relative link: ${target}`,
        ]
      : [];
  }
  return [
    ...(document === "llms.txt" && !target.startsWith("./")
      ? [`llms.txt relative links must start with ./: ${target}`]
      : []),
    ...(packed.has(posix.normalize(String(target.split(/[?#]/)[0])))
      ? []
      : [`${document} links a file that is not in the tarball: ${target}`]),
  ];
}

// Inline [text](target) links are the ones checked; neither file uses reference
// links. Both files ship and are read from node_modules, so a relative link must
// resolve inside the tarball and a shipped file must not be linked on GitHub
// (wrong version).
/** @param {string} document */
function documentFailures(document) {
  if (!packed.has(document)) return [];
  const text = read(document);
  return [
    ...[...text.matchAll(/\]\(([^)\s]+)\)/g)].flatMap(([, target]) =>
      linkFailures(document, String(target)),
    ),
    ...(text.includes(DOCS_DIRECTORY)
      ? []
      : [
          `${document} does not say where the bundled docs live: ${DOCS_DIRECTORY}`,
        ]),
  ];
}

const failures = [
  ...[...REQUIRED]
    .filter((path) => !packed.has(path))
    .map((path) => `missing from the tarball: ${path}`),
  // Every export that points at source must ship, or the import breaks for consumers.
  ...(JSON.stringify(package_.exports).match(/\.\/src\/[^"]+/g) ?? [])
    .filter((target) => !packed.has(target.slice(2)))
    .map((target) => `export target missing from the tarball: ${target}`),
  ...[...packed].flatMap((path) => pathFailures(path)),
  ...["llms.txt", "README.md"].flatMap((document) =>
    documentFailures(document),
  ),
  ...(packed.has("llms.txt") && !read("llms.txt").includes(ECOSYSTEM_LINK)
    ? ["llms.txt has no Ecosystem link to https://oss.vllnt.com/llms.txt"]
    : []),
];

/**
 * Runs a command in `cwd` with inherited output.
 * @param {string} command @param {string[]} arguments_ @param {string} cwd
 */
function run(command, arguments_, cwd) {
  execFileSync(command, arguments_, { cwd, stdio: "inherit" });
}

/**
 * Type-checks `files` in the consumer under the given module setting.
 * @param {string} cwd @param {{ moduleKind: string, types: string }} setting @param {string[]} files
 */
function typecheck(cwd, { moduleKind, types }, files) {
  run(
    "pnpm",
    [
      "exec",
      "tsc",
      "--noEmit",
      "--strict",
      "--module",
      moduleKind,
      "--moduleResolution",
      moduleKind === "NodeNext" ? "NodeNext" : "Bundler",
      "--target",
      "ES2022",
      "--types",
      types,
      ...files,
    ],
    cwd,
  );
}

const BUNDLER = { moduleKind: "ESNext", types: "vite/client,node" };
const NODENEXT = { moduleKind: "NodeNext", types: "node" };

/** Builds and packs the package, then installs it in `temporary`. @param {string} root @param {string} temporary */
function installConsumer(root, temporary) {
  const tarball = `${package_.name.replace("@", "").replace("/", "-")}-${package_.version}.tgz`;
  // Lint runs before a build in CI, so build here: the tarball needs dist/.
  run("pnpm", ["build"], root);
  run("pnpm", ["pack", "--pack-destination", temporary], root);
  writeConsumerManifest(temporary);
  // The lowest supported convex (the peer range floor) and the test helper's peers.
  run(
    "pnpm",
    [
      "add",
      join(temporary, tarball),
      "convex@1.45.0",
      "typescript@5.9.3",
      "convex-test@0.0.56",
      "vite@8.2.2",
      "@types/node@22.20.2",
      "vitest@5.1.1",
      "@edge-runtime/vm@5.0.0",
    ],
    temporary,
  );
}

/** The consumer's package.json and pnpm settings. @param {string} temporary */
function writeConsumerManifest(temporary) {
  writeFileSync(
    join(temporary, "package.json"),
    JSON.stringify({
      // Corepack would otherwise fetch the newest pnpm for this folder; use the repo's pin.
      packageManager: package_.packageManager,
      pnpm: { ignoredBuiltDependencies: ["esbuild"] },
      private: true,
      type: "module",
    }),
  );
  // pnpm 11 reads the build-script policy from the workspace file, pnpm 10 from package.json.
  // No lockfile here: the repo's 7-day minimumReleaseAge keeps floating transitive deps off
  // fresh releases. pnpm 10 and 11 read it from the workspace file, not from package.json.
  writeFileSync(
    join(temporary, "pnpm-workspace.yaml"),
    "allowBuilds:\n  esbuild: false\nminimumReleaseAge: 10080\n",
  );
}

/** Docs contract on the installed package, then README examples in a stub host. @param {string} temporary */
function checkExamples(temporary) {
  const installed = join(temporary, "node_modules", package_.name);
  const examples = checkDocumentation(installed, temporary);
  const hostFiles = writeHost(
    temporary,
    convexHost(installed, examples),
    examples,
  );
  typecheck(temporary, BUNDLER, hostFiles);
  // The README's own vitest.config.mts runs its test example.
  run("pnpm", ["exec", "vitest", "run"], temporary);
}

/** Consumer imports of every entry type-check and load. @param {string} temporary */
function checkImports(temporary) {
  const { name } = package_;
  writeFileSync(
    join(temporary, "consumer.ts"),
    `
import { Invitations } from "${name}";
import type { ComponentApi } from "${name}/_generated/component.js";
import type { ComponentApi as BareComponentApi } from "${name}/_generated/component";
import config from "${name}/convex.config.js";
import bareConfig from "${name}/convex.config";
import { defineApp } from "convex/server";
declare const component: ComponentApi;
declare const bareComponent: BareComponentApi;
const client = new Invitations(component);
const bareClient = new Invitations(bareComponent);
const app = defineApp(); app.use(config); app.use(bareConfig, { name: "bare" });
void client; void bareClient; void app;
`,
  );
  typecheck(temporary, NODENEXT, ["consumer.ts"]);
}

/** The shipped `/test` helper type-checks for both module settings. @param {string} temporary */
function checkTestHelper(temporary) {
  const { name } = package_;
  writeFileSync(
    join(temporary, "registration.ts"),
    `
import { register } from "${name}/test";
import { convexTest } from "convex-test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
const host = defineSchema({ unrelated: defineTable({ label: v.string() }) });
register(convexTest(host, {}), "custom");
`,
  );
  typecheck(temporary, BUNDLER, ["registration.ts"]);
  // The shipped test helper is TypeScript source: it must also compile for NodeNext consumers.
  typecheck(temporary, NODENEXT, ["registration.ts"]);
}

/** The runtime entries load in Node. @param {string} temporary */
function checkRuntimeImports(temporary) {
  const { name } = package_;
  run(
    "node",
    [
      "--input-type=module",
      "-e",
      `import { Invitations } from "${name}"; import config from "${name}/convex.config.js"; import bareConfig from "${name}/convex.config"; if (!Invitations || !config || !bareConfig) throw Error("missing export");`,
    ],
    temporary,
  );
}

/** Builds, packs and installs the package in a temporary consumer and checks it there. */
function checkInstalled() {
  const root = process.cwd();
  const temporary = mkdtempSync(join(tmpdir(), "invitations-consumer-"));
  try {
    installConsumer(root, temporary);
    checkExamples(temporary);
    checkImports(temporary);
    checkTestHelper(temporary);
    checkRuntimeImports(temporary);
    console.info(
      "OK    docs contract, README examples and consumer imports pass on the installed tarball",
    );
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

if (failures.length > 0) {
  console.error(
    `FAIL package contents (${failures.length}):\n${failures.map((failure) => `  - ${failure}`).join("\n")}`,
  );
  process.exitCode = 1;
} else {
  console.info(
    `OK    package contents: ${packed.size} files, required files present, llms.txt and README.md links resolve inside the tarball`,
  );
  checkInstalled();
}

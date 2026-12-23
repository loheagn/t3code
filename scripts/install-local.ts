#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };

import { getDefaultBuildArch } from "./lib/build-target-arch.ts";

const CLI_SHIM_MARKER = "Written by T3 Code: runs the desktop app's bundled t3 CLI.";
const SERVER_ENTRY = "apps/server/dist/bin.mjs";
const LocalInstallArch = Schema.Literals(["arm64", "x64"]);

export class LocalInstallUnsupportedPlatformError extends Schema.TaggedError<LocalInstallUnsupportedPlatformError>()(
  "LocalInstallUnsupportedPlatformError",
  { platform: Schema.String },
) {
  override get message(): string {
    return `install:local currently supports macOS only (detected ${this.platform}).`;
  }
}

export class LocalInstallCommandFailedError extends Schema.TaggedError<LocalInstallCommandFailedError>()(
  "LocalInstallCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

export class LocalInstallAppBundleMissingError extends Schema.TaggedError<LocalInstallAppBundleMissingError>()(
  "LocalInstallAppBundleMissingError",
  { searchedPaths: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Built .app bundle not found in: ${this.searchedPaths.join(", ")}.`;
  }
}

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const renderMacCliShim = (input: {
  readonly shimPath: string;
  readonly t3Home: string;
  readonly executable: string;
  readonly entry: string;
}) =>
  [
    "#!/bin/sh",
    `# ${CLI_SHIM_MARKER}`,
    `export T3CODE_CLI_PATH=${shellWord(input.shimPath)}`,
    `home=${shellWord(input.t3Home)}`,
    'export T3CODE_HOME="${T3CODE_HOME:-$home}"',
    "export ELECTRON_RUN_AS_NODE=1",
    `app=${shellWord(input.executable)}`,
    'if [ ! -x "$app" ]; then',
    '  echo "T3 Code has moved or been removed. Open the app once to update this command." >&2',
    "  exit 127",
    "fi",
    `exec "$app" ${shellWord(input.entry)} "$@"`,
    "",
  ].join("\n");

const runInherited = Effect.fn("runInherited")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly label: string;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      stdout: "inherit",
      stderr: "inherit",
      shell: false,
    }),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new LocalInstallCommandFailedError({ command: options.label, exitCode });
  }
});

const findBuiltAppBundle = Effect.fn("findBuiltAppBundle")(function* (
  releaseDir: string,
  arch: typeof LocalInstallArch.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const productName = desktopPackageJson.productName ?? "T3 Code";
  const candidateDirs = arch === "arm64" ? ["mac-arm64", "mac"] : ["mac", "mac-x64"];
  const searchedPaths: Array<string> = [];

  for (const dirName of candidateDirs) {
    const dirPath = path.join(releaseDir, dirName);
    searchedPaths.push(dirPath);
    if (!(yield* fs.exists(dirPath))) continue;

    const preferred = path.join(dirPath, `${productName}.app`);
    if (yield* fs.exists(preferred)) {
      return { appPath: preferred, appName: `${productName}.app`, productName };
    }

    const entries = yield* fs.readDirectory(dirPath);
    const appEntry = entries.find((entry) => entry.endsWith(".app"));
    if (appEntry !== undefined) {
      return {
        appPath: path.join(dirPath, appEntry),
        appName: appEntry,
        productName: appEntry.replace(/\.app$/u, ""),
      };
    }
  }

  return yield* new LocalInstallAppBundleMissingError({ searchedPaths });
});

const ensureCliShim = Effect.fn("ensureCliShim")(function* (input: {
  readonly installedAppPath: string;
  readonly productName: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const t3Home = path.join(homeDir, ".t3");
  const shimPath = path.join(t3Home, "bin", "t3");
  const localBinDir = path.join(homeDir, ".local", "bin");
  const linkPath = path.join(localBinDir, "t3");

  const content = renderMacCliShim({
    shimPath,
    t3Home,
    executable: path.join(input.installedAppPath, "Contents", "MacOS", input.productName),
    entry: path.join(input.installedAppPath, "Contents", "Resources", "app.asar", SERVER_ENTRY),
  });

  const existingShim = yield* fs.readFileString(shimPath).pipe(Effect.option);
  if (Option.isSome(existingShim) && !existingShim.value.includes(CLI_SHIM_MARKER)) {
    yield* Effect.logWarning(`[install-local] Skipped overwriting non-T3 file at ${shimPath}`);
    return Option.none<string>();
  }

  if (Option.getOrUndefined(existingShim) !== content) {
    yield* fs.makeDirectory(path.dirname(shimPath), { recursive: true });
    yield* fs.writeFileString(shimPath, content, { mode: 0o755 });
    yield* fs.chmod(shimPath, 0o755);
  }

  yield* fs.makeDirectory(localBinDir, { recursive: true });
  const existingLink = yield* fs.readLink(linkPath).pipe(Effect.option);
  if (Option.isSome(existingLink)) {
    if (existingLink.value !== shimPath) {
      const targetContent = yield* fs.readFileString(linkPath).pipe(Effect.option);
      if (Option.isSome(targetContent) && !targetContent.value.includes(CLI_SHIM_MARKER)) {
        yield* Effect.logWarning(
          `[install-local] Left existing t3 symlink at ${linkPath} (-> ${existingLink.value})`,
        );
        return Option.some(shimPath);
      }
      yield* fs.remove(linkPath, { force: true });
      yield* fs.symlink(shimPath, linkPath);
    }
    return Option.some(linkPath);
  }

  if (yield* fs.exists(linkPath)) {
    yield* Effect.logWarning(`[install-local] Left existing non-symlink file at ${linkPath}`);
    return Option.some(shimPath);
  }

  yield* fs.symlink(shimPath, linkPath);
  return Option.some(linkPath);
});

export const installLocalMac = Effect.fn("installLocalMac")(function* (input: {
  readonly arch: Option.Option<typeof LocalInstallArch.Type>;
  readonly appsDir: string;
  readonly rebuildNative: boolean;
  readonly skipBuild: boolean;
  readonly skipCli: boolean;
  readonly openApp: boolean;
  readonly verbose: boolean;
}) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") {
    return yield* new LocalInstallUnsupportedPlatformError({ platform });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const hostEnv = yield* HostProcess.Environment;
  const nodeExecutable = yield* HostProcess.ExecutablePath;
  const arch = Option.isSome(input.arch)
    ? input.arch.value
    : ((yield* getDefaultBuildArch("mac", { archChoices: ["arm64", "x64"] })) as "arm64" | "x64");

  const rustTarget = arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  const cachedMonitor = path.join(
    repoRoot,
    "native/resource-monitor/target",
    rustTarget,
    "release/t3-resource-monitor",
  );
  const reuseResourceMonitor = !input.rebuildNative && (yield* fs.exists(cachedMonitor));

  const localBin = path.join(repoRoot, "node_modules/.bin");
  const currentPath = hostEnv.PATH ?? "";
  const buildPath = currentPath.split(":").includes(localBin)
    ? currentPath
    : `${localBin}:${currentPath}`;

  const buildArgs = [
    path.join(repoRoot, "scripts/build-desktop-artifact.ts"),
    "--platform",
    "mac",
    "--target",
    "dir",
    "--arch",
    arch,
    ...(input.skipBuild ? ["--skip-build"] : []),
    ...(input.verbose ? ["--verbose"] : []),
  ];

  yield* Effect.log(
    `[install-local] Building mac/${arch} app bundle${reuseResourceMonitor ? " (reusing cached Rust resource-monitor)" : ""}...`,
  );

  yield* runInherited(nodeExecutable, buildArgs, {
    cwd: repoRoot,
    env: {
      ...hostEnv,
      PATH: buildPath,
      ...(reuseResourceMonitor ? { T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR: "1" } : {}),
    },
    label: "build-desktop-artifact",
  });

  const releaseDir = path.join(repoRoot, "release");
  const built = yield* findBuiltAppBundle(releaseDir, arch);
  const installedAppPath = path.join(input.appsDir, built.appName);

  yield* Effect.log(`[install-local] Installing ${built.appName} to ${installedAppPath}...`);
  yield* fs.makeDirectory(input.appsDir, { recursive: true });
  yield* fs.remove(installedAppPath, { recursive: true, force: true });
  yield* runInherited("ditto", [built.appPath, installedAppPath], {
    cwd: repoRoot,
    label: `ditto ${built.appName}`,
  });

  const cliPath = input.skipCli
    ? Option.none<string>()
    : yield* ensureCliShim({ installedAppPath, productName: built.productName });

  if (input.openApp) {
    yield* runInherited("open", [installedAppPath], {
      cwd: repoRoot,
      label: `open ${built.appName}`,
    });
  }

  yield* Effect.log(
    `[install-local] Installed ${installedAppPath}${Option.isSome(cliPath) ? ` and CLI at ${cliPath.value}` : ""}.`,
  );
  return { installedAppPath, cliPath: Option.getOrNull(cliPath) };
});

const command = Command.make(
  "install-local",
  {
    arch: Flag.Literals("arch", ["arm64", "x64"]).pipe(
      Flag.withDescription("Target macOS architecture (defaults to host architecture)."),
      Flag.optional,
    ),
    appsDir: Flag.String("apps-dir").pipe(
      Flag.withDescription("Destination directory for the .app bundle."),
      Flag.withDefault("/Applications"),
    ),
    rebuildNative: Flag.Boolean("rebuild-native").pipe(
      Flag.withDescription("Force rebuilding native/resource-monitor even when cached."),
      Flag.withDefault(false),
    ),
    skipBuild: Flag.Boolean("skip-build").pipe(
      Flag.withDescription("Skip `vp run build:desktop` and reuse existing dist outputs."),
      Flag.withDefault(false),
    ),
    skipCli: Flag.Boolean("skip-cli").pipe(
      Flag.withDescription("Do not install or update the ~/.local/bin/t3 CLI symlink."),
      Flag.withDefault(false),
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDescription("Launch the installed app when finished."),
      Flag.withDefault(false),
    ),
    verbose: Flag.Boolean("verbose").pipe(
      Flag.withDescription("Stream full subprocess build logs."),
      Flag.withDefault(false),
    ),
  },
  (config) =>
    installLocalMac({
      arch: config.arch,
      appsDir: config.appsDir,
      rebuildNative: config.rebuildNative,
      skipBuild: config.skipBuild,
      skipCli: config.skipCli,
      openApp: config.open,
      verbose: config.verbose,
    }),
).pipe(
  Command.withDescription(
    "Incrementally build the macOS desktop app (--target dir) and install it to /Applications with the t3 CLI.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.consolePretty()]))),
    NodeRuntime.runMain,
  );
}

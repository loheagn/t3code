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
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };

import { getDefaultBuildArch } from "./lib/build-target-arch.ts";
import signMacos from "./sign-macos.ts";

const CLI_SHIM_MARKER = "Written by T3 Code: runs the desktop app's bundled t3 CLI.";
const SERVER_ENTRY = "apps/server/dist/bin.mjs";
const DEFAULT_LOCAL_CERT_NAME = "T3 Code Local Codesign";
const EMPTY_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict/>
</plist>
`;
const LocalInstallArch = Schema.Literals(["arm64", "x64"]);

export interface MacSigningIdentity {
  readonly hash: string;
  readonly name: string;
}

export type InstalledAppSignature =
  | { readonly kind: "adhoc" }
  | {
      readonly kind: "signed";
      readonly hash: string | undefined;
      readonly authority: string | undefined;
    }
  | { readonly kind: "unknown" };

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

export class LocalInstallSigningIdentityNotFoundError extends Schema.TaggedError<LocalInstallSigningIdentityNotFoundError>()(
  "LocalInstallSigningIdentityNotFoundError",
  {
    requested: Schema.String,
    available: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    const suffix =
      this.available.length > 0
        ? ` Valid Code Signing identities: ${this.available.join(", ")}.`
        : " No valid Code Signing identities were found in your Keychain (run with --setup-cert to create one).";
    return `macOS signing identity "${this.requested}" was not found.${suffix}`;
  }
}

export class LocalInstallSigningIdentityAmbiguousError extends Schema.TaggedError<LocalInstallSigningIdentityAmbiguousError>()(
  "LocalInstallSigningIdentityAmbiguousError",
  {
    requested: Schema.String,
    matches: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `macOS signing identity "${this.requested}" matched multiple certificates: ${this.matches.join(", ")}. Pass the exact certificate name or SHA-1 hash.`;
  }
}

export class LocalInstallSigningFailedError extends Schema.TaggedError<LocalInstallSigningFailedError>()(
  "LocalInstallSigningFailedError",
  {
    appPath: Schema.String,
    identity: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to sign ${this.appPath} with "${this.identity}".`;
  }
}

export class LocalInstallCertSetupError extends Schema.TaggedError<LocalInstallCertSetupError>()(
  "LocalInstallCertSetupError",
  {
    certName: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to create and trust local Code Signing certificate "${this.certName}": ${this.reason}`;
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

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const runCaptured = Effect.fn("runCaptured")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options?: { readonly cwd?: string },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      stdout: "pipe",
      stderr: "pipe",
      shell: false,
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode } as const;
});

export function parseCodeSigningIdentities(stdout: string): ReadonlyArray<MacSigningIdentity> {
  const seen = new Set<string>();
  const identities: Array<MacSigningIdentity> = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/u.exec(line);
    if (!match) continue;
    const hash = match[1]!.toUpperCase();
    const name = match[2]!;
    if (seen.has(hash)) continue;
    seen.add(hash);
    identities.push({ hash, name });
  }
  return identities;
}

export function parseInstalledAppSignature(output: string): InstalledAppSignature {
  if (/^Signature=adhoc$/mu.test(output) || /designated\s*=>\s*cdhash\s+H"/u.test(output)) {
    return { kind: "adhoc" };
  }
  const hashMatch = /certificate leaf\s*=\s*H"([0-9a-fA-F]{40})"/u.exec(output);
  const authorityMatch = /^Authority=(.+)$/mu.exec(output);
  const hash = hashMatch?.[1]?.toUpperCase();
  const authority = authorityMatch?.[1]?.trim();
  if (hash !== undefined || authority !== undefined) {
    return { kind: "signed", hash, authority };
  }
  return { kind: "unknown" };
}

export const selectLocalSigningIdentity = Effect.fn("selectLocalSigningIdentity")(
  function* (input: {
    readonly identities: ReadonlyArray<MacSigningIdentity>;
    readonly requestedIdentity?: string | undefined;
    readonly installedSignature?: InstalledAppSignature | undefined;
  }) {
    const formatIdentity = (identity: MacSigningIdentity) =>
      `"${identity.name}" (${identity.hash.slice(0, 8)})`;

    const requested = input.requestedIdentity?.trim();
    if (requested) {
      const requestedUpper = requested.toUpperCase();
      const byHash = input.identities.find((identity) => identity.hash === requestedUpper);
      if (byHash) return Option.some(byHash);

      const byExactName = input.identities.find((identity) => identity.name === requested);
      if (byExactName) return Option.some(byExactName);

      const requestedLower = requested.toLowerCase();
      const byLowerName = input.identities.find(
        (identity) => identity.name.toLowerCase() === requestedLower,
      );
      if (byLowerName) return Option.some(byLowerName);

      const bySubstring = input.identities.filter((identity) =>
        identity.name.toLowerCase().includes(requestedLower),
      );
      if (bySubstring.length === 1) return Option.some(bySubstring[0]!);
      if (bySubstring.length > 1) {
        return yield* new LocalInstallSigningIdentityAmbiguousError({
          requested,
          matches: bySubstring.map(formatIdentity),
        });
      }
      return yield* new LocalInstallSigningIdentityNotFoundError({
        requested,
        available: input.identities.map(formatIdentity),
      });
    }

    if (input.identities.length === 0) {
      return Option.none<MacSigningIdentity>();
    }

    if (input.installedSignature?.kind === "signed") {
      const { hash, authority } = input.installedSignature;
      if (hash) {
        const byInstalledHash = input.identities.find((identity) => identity.hash === hash);
        if (byInstalledHash) return Option.some(byInstalledHash);
      }
      if (authority) {
        const byInstalledAuthority = input.identities.find(
          (identity) => identity.name === authority,
        );
        if (byInstalledAuthority) return Option.some(byInstalledAuthority);
      }
    }

    const defaultLocal = input.identities.find(
      (identity) => identity.name.toLowerCase() === DEFAULT_LOCAL_CERT_NAME.toLowerCase(),
    );
    if (defaultLocal) return Option.some(defaultLocal);

    if (input.identities.length === 1) {
      return Option.some(input.identities[0]!);
    }

    const preferred =
      input.identities.find((identity) => identity.name.toLowerCase().includes("local codesign")) ??
      input.identities.find((identity) => identity.name.startsWith("Apple Development:")) ??
      input.identities.find((identity) => identity.name.startsWith("Developer ID Application:")) ??
      input.identities[0]!;
    return Option.some(preferred);
  },
);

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

const listMacCodeSigningIdentities = Effect.fn("listMacCodeSigningIdentities")(function* () {
  const result = yield* runCaptured("security", ["find-identity", "-v", "-p", "codesigning"]).pipe(
    Effect.orElseSucceed(() => ({ stdout: "", stderr: "", exitCode: 1 })),
  );
  if (result.exitCode !== 0) {
    return [] as ReadonlyArray<MacSigningIdentity>;
  }
  return parseCodeSigningIdentities(result.stdout);
});

const inspectInstalledAppSignature = Effect.fn("inspectInstalledAppSignature")(function* (
  appPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(appPath))) {
    return Option.none<InstalledAppSignature>();
  }
  const [display, requirements] = yield* Effect.all(
    [
      runCaptured("codesign", ["-dvv", appPath]).pipe(
        Effect.orElseSucceed(() => ({ stdout: "", stderr: "", exitCode: 1 })),
      ),
      runCaptured("codesign", ["-d", "-r-", appPath]).pipe(
        Effect.orElseSucceed(() => ({ stdout: "", stderr: "", exitCode: 1 })),
      ),
    ],
    { concurrency: "unbounded" },
  );
  const combined = `${display.stdout}\n${display.stderr}\n${requirements.stdout}\n${requirements.stderr}`;
  return Option.some(parseInstalledAppSignature(combined));
});

const randomHex = (byteLength: number): string => {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const ensureLocalCodesignCertificate = Effect.fn("ensureLocalCodesignCertificate")(function* (
  certName: string,
) {
  const trimmedName = certName.trim();
  if (trimmedName.length === 0 || /[\r\n=[\]]/u.test(trimmedName)) {
    return yield* new LocalInstallCertSetupError({
      certName,
      reason: "Certificate name must be non-empty and cannot contain newlines, '=', '[', or ']'.",
    });
  }

  const existing = (yield* listMacCodeSigningIdentities()).find(
    (identity) => identity.name === trimmedName,
  );
  if (existing) {
    yield* Effect.log(
      `[install-local] Reusing existing trusted Code Signing certificate "${existing.name}" (${existing.hash.slice(0, 8)}).`,
    );
    return existing;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDir = yield* HostProcess.HomeDirectory;
  const loginKeychain = path.join(homeDir, "Library", "Keychains", "login.keychain-db");
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-local-cert-" });
  const opensslConfigPath = path.join(tempDir, "openssl.cnf");
  const keyPath = path.join(tempDir, "key.pem");
  const certPath = path.join(tempDir, "cert.pem");
  const p12Path = path.join(tempDir, "cert.p12");
  const passPath = path.join(tempDir, "p12.pass");
  const passphrase = randomHex(24);

  const opensslConfig = [
    "[req]",
    "distinguished_name = req_dn",
    "x509_extensions = v3_codesign",
    "prompt = no",
    "",
    "[req_dn]",
    `CN = ${trimmedName}`,
    "",
    "[v3_codesign]",
    "basicConstraints = critical, CA:FALSE",
    "keyUsage = critical, digitalSignature",
    "extendedKeyUsage = critical, codeSigning",
    "subjectKeyIdentifier = hash",
    "authorityKeyIdentifier = keyid",
    "",
  ].join("\n");

  yield* fs.writeFileString(opensslConfigPath, opensslConfig);
  yield* fs.writeFileString(passPath, `${passphrase}\n`, { mode: 0o600 });

  yield* Effect.log(
    `[install-local] Creating 10-year self-signed Code Signing certificate "${trimmedName}" in login Keychain...`,
  );

  // macOS's built-in LibreSSL produces PKCS#12 archives accepted by `security import` without legacy flags.
  yield* runInherited(
    "/usr/bin/openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-sha256",
      "-nodes",
      "-days",
      "3650",
      "-config",
      opensslConfigPath,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { label: "openssl req (local codesign cert)" },
  );
  yield* runInherited(
    "/usr/bin/openssl",
    [
      "pkcs12",
      "-export",
      "-inkey",
      keyPath,
      "-in",
      certPath,
      "-out",
      p12Path,
      "-passout",
      `file:${passPath}`,
    ],
    { label: "openssl pkcs12 (local codesign cert)" },
  );
  yield* runInherited(
    "security",
    ["import", p12Path, "-k", loginKeychain, "-P", passphrase, "-T", "/usr/bin/codesign"],
    { label: "security import (local codesign cert)" },
  );
  yield* Effect.log(
    "[install-local] Trusting certificate for Code Signing (macOS may prompt for Touch ID or your login password once)...",
  );
  yield* runInherited(
    "security",
    ["add-trusted-cert", "-p", "codeSign", "-k", loginKeychain, certPath],
    { label: "security add-trusted-cert" },
  );

  const created = (yield* listMacCodeSigningIdentities()).find(
    (identity) => identity.name === trimmedName,
  );
  if (!created) {
    return yield* new LocalInstallCertSetupError({
      certName: trimmedName,
      reason:
        "Certificate was imported, but did not appear as a valid Code Signing identity in `security find-identity -v -p codesigning`.",
    });
  }
  return created;
});

const signMacAppBundle = Effect.fn("signMacAppBundle")(function* (
  appPath: string,
  identity: MacSigningIdentity,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-local-sign-" });
  const entitlementsPath = path.join(tempDir, "entitlements.plist");
  yield* fs.writeFileString(entitlementsPath, EMPTY_ENTITLEMENTS_PLIST);

  // Use a stable keychain certificate without hardened runtime or Apple's timestamp server
  // so local self-signed builds work offline and keep an identical Designated Requirement across reinstalls.
  yield* Effect.tryPromise({
    try: () =>
      signMacos({
        app: appPath,
        identity: identity.hash,
        // @electron/osx-sign validates with `security find-identity -v` (basic policy), which omits
        // self-signed certs trusted only for Code Signing; we already validated with `-p codesigning`.
        identityValidation: false,
        preAutoEntitlements: false,
        preEmbedProvisioningProfile: false,
        optionsForFile: () => ({
          hardenedRuntime: false,
          timestamp: "none",
          entitlements: entitlementsPath,
        }),
      }),
    catch: (cause) =>
      new LocalInstallSigningFailedError({
        appPath,
        identity: identity.name,
        cause,
      }),
  });
});

function signatureTransitionLabel(
  previous: Option.Option<InstalledAppSignature>,
  next: MacSigningIdentity,
): string | undefined {
  if (Option.isNone(previous)) return undefined;
  const prev = previous.value;
  if (prev.kind === "adhoc") return "ad-hoc";
  if (prev.kind === "signed") {
    if (prev.hash && prev.hash === next.hash) return undefined;
    if (!prev.hash && prev.authority && prev.authority === next.name) return undefined;
    return prev.authority ? `"${prev.authority}"` : (prev.hash?.slice(0, 8) ?? "previous cert");
  }
  return undefined;
}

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
  readonly signIdentity: Option.Option<string>;
  readonly skipSign: boolean;
  readonly setupCert: boolean;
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

  const expectedProductName = desktopPackageJson.productName ?? "T3 Code";
  const expectedInstalledAppPath = path.join(input.appsDir, `${expectedProductName}.app`);
  const previousExpectedSignature = yield* inspectInstalledAppSignature(expectedInstalledAppPath);

  const requestedIdentity =
    Option.getOrUndefined(input.signIdentity)?.trim() ||
    hostEnv.T3CODE_LOCAL_SIGN_IDENTITY?.trim() ||
    undefined;

  let selectedIdentity: Option.Option<MacSigningIdentity>;
  if (input.skipSign) {
    yield* Effect.logWarning(
      "[install-local] Skipping local code signing (--skip-sign); macOS permissions (e.g. Full Disk Access) will reset on reinstall.",
    );
    selectedIdentity = Option.none();
  } else if (input.setupCert) {
    const cert = yield* ensureLocalCodesignCertificate(
      requestedIdentity ?? DEFAULT_LOCAL_CERT_NAME,
    );
    selectedIdentity = Option.some(cert);
  } else {
    const identities = yield* listMacCodeSigningIdentities();
    selectedIdentity = yield* selectLocalSigningIdentity({
      identities,
      requestedIdentity,
      installedSignature: Option.getOrUndefined(previousExpectedSignature),
    });
    if (Option.isSome(selectedIdentity)) {
      yield* Effect.log(
        `[install-local] Using macOS signing identity "${selectedIdentity.value.name}" (${selectedIdentity.value.hash.slice(0, 8)}) to preserve system permissions across reinstalls.`,
      );
    } else {
      yield* Effect.logWarning(
        `[install-local] No valid macOS Code Signing certificate found in Keychain; app will stay ad-hoc signed and macOS permissions (e.g. Full Disk Access) will reset on reinstall. Run "pnpm run install:local --setup-cert" once to create a local certificate, or pass "--sign-identity <name>".`,
      );
    }
  }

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
  const previousSignature =
    installedAppPath === expectedInstalledAppPath
      ? previousExpectedSignature
      : yield* inspectInstalledAppSignature(installedAppPath);

  if (Option.isSome(selectedIdentity)) {
    yield* Effect.log(
      `[install-local] Signing ${built.appName} with "${selectedIdentity.value.name}"...`,
    );
    yield* signMacAppBundle(built.appPath, selectedIdentity.value);
  }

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

  if (Option.isSome(selectedIdentity)) {
    const transition = signatureTransitionLabel(previousSignature, selectedIdentity.value);
    if (transition !== undefined) {
      yield* Effect.log(
        `[install-local] Code signature changed (${transition} -> "${selectedIdentity.value.name}"). Re-grant macOS permissions (e.g. Full Disk Access) once if needed; future reinstalls with this certificate will preserve them.`,
      );
    }
  }

  yield* Effect.log(
    `[install-local] Installed ${installedAppPath}${Option.isSome(cliPath) ? ` and CLI at ${cliPath.value}` : ""}${Option.isSome(selectedIdentity) ? ` (signed with "${selectedIdentity.value.name}")` : " (ad-hoc signed)"}.`,
  );
  return {
    installedAppPath,
    cliPath: Option.getOrNull(cliPath),
    signingIdentity: Option.getOrNull(selectedIdentity),
  };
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
    signIdentity: Flag.String("sign-identity").pipe(
      Flag.withDescription(
        "macOS Keychain Code Signing certificate name or SHA-1 hash (env: T3CODE_LOCAL_SIGN_IDENTITY). Defaults to reusing the installed app's certificate or auto-detecting a valid local certificate.",
      ),
      Flag.optional,
    ),
    skipSign: Flag.Boolean("skip-sign").pipe(
      Flag.withDescription("Skip local certificate signing and keep the ad-hoc signature."),
      Flag.withDefault(false),
    ),
    setupCert: Flag.Boolean("setup-cert").pipe(
      Flag.withDescription(
        `Create and trust a local "${DEFAULT_LOCAL_CERT_NAME}" self-signed Code Signing certificate in the login Keychain if missing.`,
      ),
      Flag.withDefault(false),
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
      signIdentity: config.signIdentity,
      skipSign: config.skipSign,
      setupCert: config.setupCert,
      rebuildNative: config.rebuildNative,
      skipBuild: config.skipBuild,
      skipCli: config.skipCli,
      openApp: config.open,
      verbose: config.verbose,
    }),
).pipe(
  Command.withDescription(
    "Incrementally build, locally code-sign, and install the macOS desktop app (--target dir) to /Applications with the t3 CLI.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, Logger.layer([Logger.consolePretty()]))),
    NodeRuntime.runMain,
  );
}

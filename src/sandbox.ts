// agy's own terminal sandbox. pi-agy-acp has no sandbox of its own.
//
// agy offers its `auto` mode only when its OS sandbox works (Linux
// namespaces, macOS sandbox-exec, Windows 11 24H2+). In auto mode, agy's
// shell commands run in the sandbox. Without the sandbox, Pi uses
// `accept-edits`: agy edits workspace files and asks before each command.
//
// When the sandbox is not available, Pi says why (agy's own log line, or
// checks of the host) and how to fix it, and you choose to continue without
// it or to stop. `"sandbox": "off"` in ~/.pi/agent/pi-agy-acp.json turns this
// off: no auto mode and no question.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configPath } from "./dirs.ts";

export type SandboxSetting = "on" | "off";
/** The mode with the sandbox, and the mode without it. */
export const SANDBOX_MODE = "auto";
export const NO_SANDBOX_MODE = "accept-edits";

/** `sandbox` from PI_ANTIGRAVITY_SANDBOX or the config file. On by default. */
export function sandboxSetting(env: Record<string, string | undefined> = process.env, file = configPath(env)): SandboxSetting {
  const raw = (env.PI_ANTIGRAVITY_SANDBOX ?? readJson(file)?.sandbox ?? "on").toString().trim().toLowerCase();
  return raw === "off" || raw === "false" || raw === "0" ? "off" : "on";
}

/** Writes `"sandbox": "off"` to the config file, and keeps its other keys. */
export function saveSandboxOff(file = configPath()) {
  const data = readJson(file) ?? {};
  data.sandbox = "off";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

/** Keys of the removed bwrap sandbox that a config file still has. */
export function oldSandboxKeys(file: string): string[] {
  const data = readJson(file);
  if (!data) return [];
  const keys = ["sandboxReadOnly", "sandboxReadWrite"].filter((k) => k in data);
  if (data.sandbox === "bwrap") keys.unshift('sandbox: "bwrap"');
  return keys;
}

/**
 * True when agy offers auto mode in this session, false when it does not,
 * undefined when the session result does not say (then Pi tries auto).
 */
export function autoOffered(r: { modes?: { availableModes?: { id: string }[] }; configOptions?: { id: string; options?: { value?: string }[] }[] }): boolean | undefined {
  const modes = r.modes?.availableModes?.map((m) => m.id);
  if (modes?.length) return modes.includes(SANDBOX_MODE);
  const opt = r.configOptions?.find((o) => o.id === "mode");
  if (opt?.options?.length) return opt.options.some((o) => o.value === SANDBOX_MODE);
  return undefined;
}

// ---- why the sandbox is not available, and the fix ----

export interface SandboxProbe {
  platform: NodeJS.Platform;
  /** Reads a file; undefined when it is not there. */
  read(file: string): string | undefined;
  exists(file: string): boolean;
  /** agy's log folder. */
  logDir: string;
  /** The real path of the agy binary, when known. */
  agyPath?: string;
  /** Windows build number. */
  windowsBuild?: number;
}

export function hostProbe(agyPath?: string): SandboxProbe {
  return {
    platform: process.platform,
    read: (f) => {
      try {
        return fs.readFileSync(f, "utf8");
      } catch {
        return undefined;
      }
    },
    exists: (f) => fs.existsSync(f),
    logDir: path.join(os.homedir(), ".gemini", "antigravity-cli", "log"),
    agyPath,
    windowsBuild: process.platform === "win32" ? Number(os.release().split(".")[2]) || undefined : undefined,
  };
}

/** agy's own reason, from the newest "Terminal sandbox unavailable: …" line in its logs. */
export function agyLogReason(logDir: string): string | undefined {
  let files: { f: string; t: number }[] = [];
  try {
    files = fs
      .readdirSync(logDir)
      .filter((n) => n.endsWith(".log"))
      .map((n) => path.join(logDir, n))
      .map((f) => ({ f, t: fs.statSync(f).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, 5);
  } catch {
    return undefined;
  }
  for (const { f } of files) {
    let text = "";
    try {
      const fd = fs.openSync(f, "r");
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      text = buf.toString("utf8");
    } catch {
      continue;
    }
    const all = [...text.matchAll(/Terminal sandbox unavailable: ([^\n]+)/g)];
    if (all.length) return all[all.length - 1][1].trim();
  }
  return undefined;
}

export interface SandboxDiagnosis {
  cause: string;
  fix: string[];
}

const NIX_STORE = /^\/nix\/store\/[a-z0-9]{32}-([^/]+)\/(.+)$/;

/** An AppArmor profile that lets agy create user namespaces. A Nix store path becomes a glob over versions. */
export function apparmorProfile(agyPath: string): string {
  const m = NIX_STORE.exec(agyPath);
  const attach = m ? `/nix/store/*-${m[1].replace(/-\d[^/]*$/, "")}-*/${m[2]}` : agyPath;
  return [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    "# Lets agy create user namespaces for its terminal sandbox. It does not confine agy.",
    `profile agy ${attach} flags=(unconfined) {`,
    "  userns,",
    "  include if exists <local/agy>",
    "}",
    "",
  ].join("\n");
}

/** The probable cause and the fix. */
export function diagnoseSandbox(p: SandboxProbe, logReason?: string): SandboxDiagnosis {
  const reason = logReason ?? agyLogReason(p.logDir);
  const sysctl = (name: string) => p.read(`/proc/sys/${name.replace(/\./g, "/")}`)?.trim();
  if (p.platform === "linux") {
    const apparmor = sysctl("kernel.apparmor_restrict_unprivileged_userns") === "1";
    if (apparmor || /apparmor/i.test(reason ?? "")) {
      const profile = p.agyPath ? apparmorProfile(p.agyPath) : undefined;
      return {
        cause: reason ?? "AppArmor restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns = 1).",
        fix: [
          ...(profile
            ? [
                "Allow user namespaces for agy only, with an AppArmor profile (recommended):",
                "",
                "sudo tee /etc/apparmor.d/agy >/dev/null <<'EOF'",
                ...profile.trimEnd().split("\n"),
                "EOF",
                "sudo apparmor_parser -r /etc/apparmor.d/agy",
                "",
                "Or allow them for all programs:",
              ]
            : ["Allow an AppArmor profile for agy with `userns,` (see the README), or allow user namespaces for all programs:"]),
          "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0",
          "(keep it after a reboot: put that line, without `sudo sysctl -w`, in /etc/sysctl.d/60-userns.conf)",
          "",
          "Then restart Pi.",
        ],
      };
    }
    if (sysctl("user.max_user_namespaces") === "0") {
      return { cause: reason ?? "User namespaces are turned off (user.max_user_namespaces = 0).", fix: ["sudo sysctl -w user.max_user_namespaces=15000", "Then restart Pi."] };
    }
    if (sysctl("kernel.unprivileged_userns_clone") === "0") {
      return { cause: reason ?? "Unprivileged user namespaces are turned off (kernel.unprivileged_userns_clone = 0).", fix: ["sudo sysctl -w kernel.unprivileged_userns_clone=1", "Then restart Pi."] };
    }
    if (p.exists("/.dockerenv") || p.exists("/run/.containerenv")) {
      return {
        cause: reason ?? "agy runs in a container that does not allow user namespaces.",
        fix: ["Start the container with user namespaces allowed (for Docker: --security-opt seccomp=unconfined --security-opt apparmor=unconfined), or set \"sandbox\": \"off\"."],
      };
    }
  }
  if (p.platform === "win32" && p.windowsBuild !== undefined && p.windowsBuild < 26100) {
    return { cause: reason ?? `agy's sandbox needs Windows 11 24H2 or later (this is build ${p.windowsBuild}).`, fix: ["Update to Windows 11 24H2 with the August 2026 update or later."] };
  }
  return {
    cause: reason ?? "agy does not offer auto mode. Its sandbox may not work on this system, or auto mode is not rolled out to your account (business accounts do not get it).",
    fix: ["Run `agy` in a terminal and open /config: Agent Mode shows agy's reason."],
  };
}

/** agy's shared config. Over ACP, agy's sandbox takes its extra mounts from
 *  userSettings.globalPermissionGrants.allow here; it ignores the rules in
 *  antigravity-cli/settings.json (google-antigravity/antigravity-cli#1716). */
export const sharedConfigPath = (home = os.homedir()) => path.join(home, ".gemini", "config", "config.json");

/**
 * On a Nix-built agy, agy's sandbox cannot start commands without read_file
 * rules for the Nix store: agy does not mount /nix, and its sandbox helper
 * needs the Nix glibc ("sbox: exec /proc/self/exe: no such file or directory").
 */
export function nixRulesMissing(agyPath: string | undefined, configFile = sharedConfigPath(), home = os.homedir()): string[] {
  if (!agyPath?.startsWith("/nix/store/")) return [];
  const allow: unknown = readJson(configFile)?.userSettings?.globalPermissionGrants?.allow;
  const have = new Set(Array.isArray(allow) ? allow : []);
  const want = ["read_file(/nix/store)", `read_file(${path.join(home, ".nix-profile")})`, `read_file(${path.join(home, ".local", "state", "nix", "profiles")})`];
  if (have.has("read_file(*)") || have.has("read_file(/nix)") || have.has("read_file(/nix/store)")) return [];
  return want.filter((r) => !have.has(r));
}

/** The real path of a command on PATH. */
export function resolveCommand(command: string, envPath = process.env.PATH ?? ""): string | undefined {
  const candidates = command.includes("/") ? [command] : envPath.split(path.delimiter).filter(Boolean).map((d) => path.join(d, command));
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return fs.realpathSync(c);
    } catch {}
  }
  return undefined;
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) ?? undefined;
  } catch {
    return undefined;
  }
}

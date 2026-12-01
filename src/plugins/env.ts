/**
 * The environment of a process a build starts for a plugin or a tool.
 *
 * It is scrubbed so that nothing from the build's own environment (tokens, keys) reaches
 * the child. On Windows a child that has no `SystemRoot` cannot load the system's random
 * number provider, and Node 26.14 asserts at start-up (`ncrypto::CSPRNG`, exit code 134),
 * so there, and only there, `SystemRoot` is copied from the parent. Nothing else is added:
 * no `windir`, no `SystemDrive`, no `PATH`. If the parent has no `SystemRoot`, none is made up.
 *
 * The platform and the parent's environment are parameters so that the Windows result can be
 * tested on any system. Keep in step with `rust/src/plugins/env.rs`.
 */

/** The only variables copied from the parent on Windows. */
export const WINDOWS_KEPT_ENV: readonly string[] = ['SystemRoot'];

/** What a process needs in order to start on `platform`, taken from `parent`. Empty off Windows. */
export function startupEnv(platform: string = process.platform, parent: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform !== 'win32') return out;
  for (const name of WINDOWS_KEPT_ENV) {
    // Windows names are case-insensitive; the parent may spell it SYSTEMROOT.
    const key = Object.keys(parent).find((k) => k.toLowerCase() === name.toLowerCase());
    const value = key === undefined ? undefined : parent[key];
    if (value !== undefined && value !== '') out[name] = value;
  }
  return out;
}

/** The environment of a JavaScript plugin's Node process: empty, plus `startupEnv`. */
export function pluginEnv(platform?: string, parent?: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return startupEnv(platform, parent);
}

/** The environment of an allow-listed tool: a fixed `PATH`, plus `startupEnv`. */
export function toolEnv(base: Readonly<Record<string, string>>, platform?: string, parent?: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return { ...base, ...startupEnv(platform, parent) };
}

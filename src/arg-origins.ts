/**
 * Which `--build-arg-file` each value of a build-args object came from, so that messages can name the
 * file instead of a `--build-arg` flag that was never passed. Kept beside the object, not in it: the
 * values stay a plain `Record<string, string>`. No IO, so the planner stays browser-safe.
 */
export const buildArgFiles = new WeakMap<object, ReadonlyMap<string, string>>();

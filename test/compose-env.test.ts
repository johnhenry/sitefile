// Compose interpolation and env files (issue #359).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { composeEnvironment, interpolateText, interpolateValue, parseEnvFile, type InterpolationState } from '../src/compose-env.js';
import { isSitefileError } from '../src/errors.js';
import { repoRoot, tmpDir } from './helpers/cli.js';

/** The shared table: rust/tests/fixtures/compose/env.json, checked by both implementations. */
interface Fixture {
  readonly env: Record<string, string>;
  readonly texts: ReadonlyArray<{ readonly text: string; readonly out?: string; readonly unset?: string[]; readonly error?: string }>;
  readonly files: ReadonlyArray<{ readonly text: string; readonly vars?: Array<[string, string]>; readonly unset?: string[]; readonly error?: string }>;
}

class Detail extends Error {}
const fail = (detail: string): never => {
  throw new Detail(detail);
};

test('interpolation and env files: the fixture the Rust port checks too', async () => {
  const fx = JSON.parse(await fs.readFile(path.join(repoRoot, 'rust', 'tests', 'fixtures', 'compose', 'env.json'), 'utf8')) as Fixture;
  assert.ok(fx.texts.length > 1000 && fx.files.length > 500);
  const lookup = (name: string): string | undefined => (Object.hasOwn(fx.env, name) ? fx.env[name] : undefined);
  for (const c of fx.texts) {
    const state: InterpolationState = { unset: [] };
    if (c.error !== undefined) assert.throws(() => interpolateText(c.text, lookup, state, fail), (e: unknown) => e instanceof Detail && e.message === c.error, c.text);
    else assert.deepEqual([interpolateText(c.text, lookup, state, fail), state.unset], [c.out, c.unset], c.text);
  }
  for (const c of fx.files) {
    const state: InterpolationState = { unset: [] };
    if (c.error !== undefined) assert.throws(() => parseEnvFile(c.text, 'f.env', lookup, state), (e: unknown) => isSitefileError(e, 'E_DATA') && e.detail === c.error, c.text);
    else assert.deepEqual([[...parseEnvFile(c.text, 'f.env', lookup, state)], state.unset], [c.vars, c.unset], c.text);
  }
});

test('every form, as Compose reads it', () => {
  const env: Record<string, string> = { SET: 'value', EMPTY: '' };
  const state: InterpolationState = { unset: [] };
  const of = (text: string): string => interpolateText(text, (name) => env[name], state, fail);
  assert.equal(of('$SET ${SET} $$SET $${SET}'), 'value value $SET ${SET}');
  assert.deepEqual([of('${SET:-d}'), of('${EMPTY:-d}'), of('${UNSET:-d}')], ['value', 'd', 'd']);
  assert.deepEqual([of('${SET-d}'), of('${EMPTY-d}'), of('${UNSET-d}')], ['value', '', 'd']);
  assert.deepEqual([of('${SET:+a}'), of('${EMPTY:+a}'), of('${UNSET:+a}')], ['a', '', '']);
  assert.deepEqual([of('${SET+a}'), of('${EMPTY+a}'), of('${UNSET+a}')], ['a', 'a', '']);
  assert.deepEqual([of('${SET:?m}'), of('${SET?m}'), of('${EMPTY?m}')], ['value', 'value', '']);
  // Nothing so far was a variable that is not set and has no default.
  assert.deepEqual(state.unset, []);
  assert.throws(() => of('${EMPTY:?must not be empty}'), (e: unknown) => e instanceof Detail && e.message === "required variable 'EMPTY' is missing a value: must not be empty");
  assert.throws(() => of('${UNSET?}'), (e: unknown) => e instanceof Detail && e.message === "required variable 'UNSET' is missing a value");
  // A default may hold variables, and is read only when it is used.
  assert.equal(of('${UNSET:-${SET}/${OTHER:-x}}'), 'value/x');
  assert.equal(of('${SET:-${UNSET:?never read}}'), 'value');
  // Not set, no default: an empty string, and the name once.
  assert.equal(of('[$NOPE|${NOPE}|${OTHER}]'), '[||]');
  assert.deepEqual(state.unset, ['NOPE', 'OTHER']);
  for (const bad of ['$', 'a $ b', '${', '${}', '${SET', '${SET:}', '${SET!x}', '$1', '${ SET }']) {
    assert.throws(() => of(bad), (e: unknown) => e instanceof Detail && e.message === `invalid interpolation in '${bad}' (write $$ for a literal $)`, bad);
  }
});

test('values are interpolated with their path in messages; keys, numbers and booleans are left alone', () => {
  const state: InterpolationState = { unset: [] };
  const env: Record<string, string> = { PORT: '8081', TAG: '1' };
  const at = (where: string, detail: string): never => fail(`${where}: ${detail}`);
  const value = { services: { $docs: { image: 'docs:${TAG}', ports: ['${PORT:-8080}:80', 80], labels: { a: '$NOPE', b: true, c: null } } } };
  assert.deepEqual(interpolateValue(value, (name) => env[name], state, at), {
    services: { $docs: { image: 'docs:1', ports: ['8081:80', 80], labels: { a: '', b: true, c: null } } },
  });
  assert.deepEqual(state.unset, ['NOPE']);
  assert.throws(
    () => interpolateValue({ services: { docs: { ports: ['80:80', '${PORT:?set PORT}'] } } }, () => undefined, state, at),
    (e: unknown) => e instanceof Detail && e.message === "services.docs.ports[1]: required variable 'PORT' is missing a value: set PORT",
  );
  // A `__proto__` key stays data.
  const odd = interpolateValue(JSON.parse('{"__proto__": {"x": "$TAG"}}'), (name) => env[name], state, at) as object;
  assert.deepEqual(Object.keys(odd), ['__proto__']);
  assert.equal(({} as { x?: string }).x, undefined);
});

test('the environment wins over env files, and a later file over an earlier one', async () => {
  const dir = await tmpDir('sitefile-compose-env-');
  await fs.writeFile(path.join(dir, '.env'), 'A=default\n');
  await fs.writeFile(path.join(dir, 'one.env'), 'A=one\nB=one\nC=${A}\n');
  await fs.writeFile(path.join(dir, 'two.env'), 'B=two\nD=${B}-${C}\n');
  const state: InterpolationState = { unset: [] };
  let lookup = await composeEnvironment(dir, '.env', [], state, {});
  assert.equal(lookup('A'), 'default');
  lookup = await composeEnvironment(dir, '.env', [path.join(dir, 'one.env'), path.join(dir, 'two.env')], state, {});
  assert.deepEqual(['A', 'B', 'C', 'D'].map(lookup), ['one', 'two', 'one', 'two-one']);
  lookup = await composeEnvironment(dir, '.env', [path.join(dir, 'one.env')], state, { A: 'process' });
  assert.deepEqual(['A', 'B', 'C'].map(lookup), ['process', 'one', 'process']);
  await assert.rejects(composeEnvironment(dir, '.env', [path.join(dir, 'missing.env')], state, {}), (e: unknown) => isSitefileError(e, 'E_NOT_FOUND') && e.detail.startsWith("cannot read env file '"));
  // No default file: nothing is read, and nothing is wrong.
  await fs.rm(path.join(dir, '.env'));
  assert.equal((await composeEnvironment(dir, '.env', [], state, {}))('A'), undefined);
  // An error names the file and the line.
  await fs.writeFile(path.join(dir, '.env'), 'A=1\nB="open\n');
  await assert.rejects(composeEnvironment(dir, 'sub/.env', [], state, {}), (e: unknown) => isSitefileError(e, 'E_DATA') && e.detail === 'sub/.env:2: expected a closing quote and nothing after it but a comment');
});

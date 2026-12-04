#!/usr/bin/env node
// Differential fixture for Compose interpolation and env files (issue #359): what src/compose-env.ts makes
// of each input, checked by test/compose-env.test.ts and by the unit tests of rust/src/compose_env.rs.
//
//   npm run build && node rust/tests/fixtures/compose/generate-env.mjs
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', '..');
const { interpolateText, parseEnvFile } = await import(pathToFileURL(path.join(root, 'lib', 'src', 'compose-env.js')).href);

let seed = 0x359;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (a) => a[Math.floor(rand() * a.length)];

/** The variables every case sees: SET and EMPTY are set, UNSET and the rest are not. */
const env = { SET: 'value', EMPTY: '', PORT: '8080', _U1: 'under', 'é': 'not a name' };

const texts = [
  'plain', '', '$SET', '${SET}', '$UNSET', '${UNSET}', '$EMPTY|', '${EMPTY}|', '$SET$PORT', '$SET-x', '$SETx', '${SET}x', '$_U1', '${_U1}',
  '${SET:-d}', '${EMPTY:-d}', '${UNSET:-d}', '${SET-d}', '${EMPTY-d}', '${UNSET-d}', '${UNSET:-}', '${UNSET-}',
  '${SET:?m}', '${EMPTY:?m}', '${UNSET:?m}', '${SET?m}', '${EMPTY?m}', '${UNSET?m}', '${UNSET:?}', '${UNSET?}', '${UNSET:?needs ${SET} $x}',
  '${SET:+a}', '${EMPTY:+a}', '${UNSET:+a}', '${SET+a}', '${EMPTY+a}', '${UNSET+a}',
  '$$', '$$SET', '$${SET}', '$$$SET', 'a$$b$$', 'cost: 5$$',
  '${UNSET:-${SET}}', '${UNSET:-${UNSET2:-deep}}', '${SET:-${UNSET:?never read}}', '${UNSET:-$SET/$PORT}', '${UNSET:-a}b}', '${UNSET:-{x}}', '${SET:+${UNSET}}',
  '${UNSET:-$$}', '${UNSET:-$${x}}', '${PORT:-8080}:80', '127.0.0.1:${PORT}:80', '${UNSET}${UNSET}${UNSET2}',
  '$', 'a$', '$ ', '$1', '${', '${}', '${ SET}', '${SET', '${SET:}', '${SET:x}', '${SET!x}', '${1X}', '${SET:-${UNSET}', '$é', '${é}', '😀$SET😀', '${UNSET:-😀}', '$-', '${SET }',
];
const atoms = ['$', '$$', '{', '}', '${', 'SET', 'EMPTY', 'UNSET', 'U2', ':-', '-', ':?', '?', ':+', '+', ':', 'x', ' ', 'é', '😀', '${SET}', '${UNSET:-', '$SET', '}'];
for (let n = 0; n < 1500; n++) texts.push(Array.from({ length: 1 + Math.floor(rand() * 9) }, () => pick(atoms)).join(''));

const fail = (detail) => {
  throw Object.assign(new Error(detail), { detail, plain: true });
};
const textCases = [...new Set(texts)].map((text) => {
  const state = { unset: [] };
  try {
    return { text, out: interpolateText(text, (name) => env[name], state, fail), unset: state.unset };
  } catch (e) {
    if (!e.plain) throw e;
    return { text, error: e.detail };
  }
});

const files = [
  '',
  '# only a comment\n\n',
  'A=1\nB=two words\nC=\n',
  'A=1\r\nB=2\r\n',
  '\uFEFFA=1\n',
  '  A = 1  \n\tB\t=\t2\t\n',
  'export A=1\nexport\tB=2\nexportC=3\nexport=4\n',
  'A=1 # comment\nB=1#not a comment\nC=#x\nD= # only a comment\n',
  "A='single $SET ${UNSET} \\n'\nB='x' # c\nC=''\n",
  'A="double $SET ${UNSET:-d} \\n\\t\\r\\"\\\\ \\$SET \\q"\nB="x" # c\nC=""\n',
  'A=$SET\nB=${A}-b\nC=${B}-${PORT}\nSET=mine\nD=$SET\n',
  'A=1\nA=2\nB=$A\n',
  'A=${UNSET}\nB=${UNSET2:-d}\nC=$UNSET\n',
  'NAME_ONLY\nSET\nA=1\n',
  'A.b-c=1\n_x=2\n',
  'A==\nB=a=b\n',
  'é=1\n',
  '1A=1\n',
  '=1\n',
  'A B=1\n',
  'just words\n',
  "A='open\n",
  "A='x' y\n",
  'A="open\n',
  'A="x" y\n',
  'A="x\\"\n',
  'A=${UNSET:?needed}\n',
  'A=1\nB=$\n',
  'A="${SET"\n',
  'A=😀 é\nB="😀\\😀"\n',
];
const eAtoms = ['A', 'B', 'SET', '=', '=', ' ', '\t', '#', "'", '"', '$', '${', '}', 'SET', 'UNSET', ':-', '\\', 'n', 'export ', 'x', 'é', '\n', '\n', '\r\n'];
for (let n = 0; n < 1000; n++) files.push(Array.from({ length: 1 + Math.floor(rand() * 14) }, () => pick(eAtoms)).join(''));

const fileCases = [...new Set(files)].map((text) => {
  const state = { unset: [] };
  try {
    return { text, vars: [...parseEnvFile(text, 'f.env', (name) => env[name], state)], unset: state.unset };
  } catch (e) {
    if (e?.code !== 'E_DATA') throw e;
    return { text, error: e.detail };
  }
});

const lines = (list) => list.map((c) => `    ${JSON.stringify(c)}`).join(',\n');
writeFileSync(path.join(here, 'env.json'), `{\n  "env": ${JSON.stringify(env)},\n  "texts": [\n${lines(textCases)}\n  ],\n  "files": [\n${lines(fileCases)}\n  ]\n}\n`);
const count = (list) => `${list.length} (${list.filter((c) => c.error === undefined).length} read)`;
console.log(`texts ${count(textCases)}, env files ${count(fileCases)}`);

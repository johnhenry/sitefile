import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build, planBuild, type BuildOptions } from '../src/executor.js';
import { DEFAULT_RECIPE_NAMES, findRecipeName, parseRecipeNames, recipeNames, resolveRecipe, resolveRecipe as resolve, setRecipeNames } from '../src/recipe.js';
import { SitefileError } from '../src/errors.js';

const temps: string[] = [];
after(async () => {
  for (const d of temps) await rm(d, { recursive: true, force: true });
});

/** A context holding a.txt and one recipe per [file name, text it writes]. */
async function site(recipes: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sitefile-recipe-'));
  temps.push(dir);
  await writeFile(path.join(dir, 'a.txt'), 'A');
  for (const [name, out] of Object.entries(recipes)) await writeFile(path.join(dir, name), `FROM scratch\nCOPY ./a.txt /${out}.txt\nEXPORT /\n`);
  return dir;
}

function opts(contextDir: string, recipeNames?: string[]): BuildOptions {
  return { contextDir, lockfile: false, ...(recipeNames ? { recipeNames } : {}) };
}

async function built(o: BuildOptions): Promise<string[]> {
  const r = await build(o);
  return [...r.output.entries()].map(([p]) => p).sort();
}

test('the default is Sitefile, and a process-wide list is used in order', async () => {
  // No other test in this file sets the list; each test file runs in its own process.
  assert.deepEqual(DEFAULT_RECIPE_NAMES, ['Sitefile']);
  assert.deepEqual(recipeNames(), ['Sitefile']);
  const dir = await site({ Sitefile: 'plain' });
  assert.equal(resolveRecipe(dir), path.join(dir, 'Sitefile'));
  assert.deepEqual(await built(opts(dir)), ['/plain.txt']);

  setRecipeNames(['Stockerfile', 'Sitefile']);
  try {
    assert.deepEqual(recipeNames(), ['Stockerfile', 'Sitefile']);
    assert.deepEqual(await built(opts(dir)), ['/plain.txt']);
    await writeFile(path.join(dir, 'Stockerfile'), 'FROM scratch\nCOPY ./a.txt /stocker.txt\nEXPORT /\n');
    assert.equal(resolveRecipe(dir), path.join(dir, 'Stockerfile'));
    assert.deepEqual(await built(opts(dir)), ['/stocker.txt']);
    assert.ok((await planBuild(opts(dir))).file.endsWith('Stockerfile'));
    // An explicit list on the options beats the process-wide one.
    assert.deepEqual(await built(opts(dir, ['Sitefile'])), ['/plain.txt']);
    setRecipeNames(['', 'a/b', '..', 'Stockerfile']);
    assert.deepEqual(recipeNames(), ['Stockerfile']);
  } finally {
    setRecipeNames([]);
  }
  assert.deepEqual(recipeNames(), ['Sitefile']);
});

test('names are tried in order, and a directory of that name is skipped', async () => {
  const dir = await site({ Third: 'third', Second: 'second' });
  assert.equal(resolve(dir, ['First', 'Second', 'Third']), path.join(dir, 'Second'));
  assert.equal(findRecipeName(dir, ['First', 'Second']), 'Second');
  assert.deepEqual(await built(opts(dir, ['Third', 'Second'])), ['/third.txt']);
  await mkdir(path.join(dir, 'Dir'));
  assert.equal(resolve(dir, ['Dir', 'Second']), path.join(dir, 'Second'));
  assert.deepEqual(parseRecipeNames(' Stockerfile, ,Sitefile,Stockerfile,a/b,..,x\\y'), ['Stockerfile', 'Sitefile']);
});

test('-f wins over the names', async () => {
  const dir = await site({ Stockerfile: 'stocker', Other: 'other' });
  assert.deepEqual(await built({ ...opts(dir, ['Stockerfile']), sitefile: path.join(dir, 'Other') }), ['/other.txt']);
  await assert.rejects(build({ ...opts(dir, ['Stockerfile']), sitefile: path.join(dir, 'Missing') }), (e: unknown) => e instanceof SitefileError && e.code === 'E_NOT_FOUND' && e.message.startsWith("cannot read Sitefile '"));
});

test('the error names the files tried; the default list keeps its message', async () => {
  const dir = await site({});
  await assert.rejects(build(opts(dir, ['Stockerfile', 'Sitefile'])), (e: unknown) => e instanceof SitefileError && e.code === 'E_NOT_FOUND' && e.message === `no recipe found in '${dir}' (tried: Stockerfile, Sitefile)`);
  assert.throws(() => resolve(dir, ['Stockerfile', 'Sitefile']), /\(tried: Stockerfile, Sitefile\)$/);
  await assert.rejects(build(opts(dir, [...DEFAULT_RECIPE_NAMES])), (e: unknown) => e instanceof SitefileError && e.message === `cannot read Sitefile '${path.join(dir, 'Sitefile')}'`);
});

// IMPORT … AS sitefile reads the same list (#334): local directories here; Git and tree sources are in the
// conformance cases net-recipe-names-import-git and recipe-names-import.
const THEME = 'STAGE assets\nRENDER <<T TO /t.txt\nfrom NAME\nT\nEXPORT /\n';

async function importing(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sitefile-recipe-import-'));
  temps.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), text);
  }
  return dir;
}

test('IMPORT AS sitefile: the first name of the list that exists in the directory is read, and labels use it', async () => {
  const dir = await importing({
    Stockerfile: 'IMPORT a FROM ./a AS sitefile\nIMPORT b FROM ./b AS sitefile\nSTAGE s FROM a+assets\nCOPY --from=b+assets / /b/\nEXPORT /\n',
    'a/Stockerfile': THEME.replace('NAME', 'a-stockerfile'),
    'b/Stockerfile': THEME.replace('NAME', 'b-stockerfile'),
    'b/Sitefile': THEME.replace('NAME', 'b-sitefile'),
  });
  const r = await build({ contextDir: dir, lockfile: false, recipeNames: ['Stockerfile', 'Sitefile'] });
  assert.equal(new TextDecoder().decode(r.output.get('/t.txt')?.bytes), 'from a-stockerfile\n');
  assert.equal(new TextDecoder().decode(r.output.get('/b/t.txt')?.bytes), 'from b-stockerfile\n');
  assert.equal(r.output.get('/t.txt')?.origin, `${path.relative(process.cwd(), path.join(dir, 'a', 'Stockerfile'))}:2 RENDER`);
  // The other order reads b's Sitefile.
  await writeFile(path.join(dir, 'Sitefile'), 'IMPORT b FROM ./b AS sitefile\nSTAGE s FROM b+assets\nEXPORT /\n');
  const r2 = await build({ contextDir: dir, lockfile: false, recipeNames: ['Sitefile', 'Stockerfile'] });
  assert.equal(new TextDecoder().decode(r2.output.get('/t.txt')?.bytes), 'from b-sitefile\n');
});

test('IMPORT AS sitefile: the process-wide list and $SITEFILE_RECIPE_NAMES apply; the default list reads only Sitefile', async () => {
  const dir = await importing({ Sitefile: 'IMPORT a FROM ./a AS sitefile\nSTAGE s FROM a+assets\nEXPORT /\n', 'a/Stockerfile': THEME.replace('NAME', 'a') });
  await assert.rejects(build({ contextDir: dir, lockfile: false }), (e: unknown) => e instanceof SitefileError && e.code === 'E_NOT_FOUND' && e.message.endsWith("IMPORT a: './a' has no Sitefile"));
  setRecipeNames(['Stockerfile', 'Sitefile']);
  try {
    assert.ok((await build({ contextDir: dir, lockfile: false })).output.get('/t.txt'));
  } finally {
    setRecipeNames([]);
  }
});

test('IMPORT AS sitefile: no name found names every one tried; a directory of that name is skipped; a symlink out is refused', async () => {
  const dir = await importing({ Sitefile: 'IMPORT a FROM ./a AS sitefile\nSTAGE s FROM a+assets\nEXPORT /\n', 'a/Sitefile': THEME.replace('NAME', 'a'), 'a/Stockerfile/x': 'x', 'outside/Stockerfile': THEME.replace('NAME', 'outside'), 'empty/x.txt': 'x' });
  const names = ['Stockerfile', 'Sitefile'];
  assert.equal(new TextDecoder().decode((await build({ contextDir: dir, lockfile: false, recipeNames: names })).output.get('/t.txt')?.bytes), 'from a\n');
  await writeFile(path.join(dir, 'Sitefile'), 'IMPORT a FROM ./empty AS sitefile\nSTAGE s FROM a+assets\nEXPORT /\n');
  await assert.rejects(build({ contextDir: dir, lockfile: false, recipeNames: names }), (e: unknown) => e instanceof SitefileError && e.code === 'E_NOT_FOUND' && e.message.endsWith("IMPORT a: './empty' has no recipe (tried: Stockerfile, Sitefile)"));
  // A Stockerfile that is a symlink out of the imported directory is refused, not skipped.
  await rm(path.join(dir, 'a', 'Stockerfile'), { recursive: true });
  await symlink('../outside/Stockerfile', path.join(dir, 'a', 'Stockerfile'));
  await writeFile(path.join(dir, 'Sitefile'), 'IMPORT a FROM ./a AS sitefile\nSTAGE s FROM a+assets\nEXPORT /\n');
  await assert.rejects(build({ contextDir: dir, lockfile: false, recipeNames: names }), (e: unknown) => e instanceof SitefileError && e.code !== 'E_NOT_FOUND');
});

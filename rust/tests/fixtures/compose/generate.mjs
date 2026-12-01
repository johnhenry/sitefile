#!/usr/bin/env node
// Differential fixture for the Compose file reader (issue #344): what src/compose-file.ts makes of each
// input, checked by test/compose.test.ts and by the unit tests of rust/src/compose_file.rs.
//
//   npm run build && node rust/tests/fixtures/compose/generate.mjs
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', '..');
const { composeSite, parseComposeDefinition } = await import(pathToFileURL(path.join(root, 'lib', 'src', 'compose-file.js')).href);

const ok = { image: 'a:1' };
/** Whole files that are refused. */
const files = [
  [],
  'services',
  {},
  { services: {} },
  { services: [] },
  { services: { '-a': ok } },
  { services: { 'a b': ok } },
  { services: { 12: ok } },
  { services: { a: 'x' } },
  { services: { a: null } },
  { services: { a: { image: '' } } },
  { services: { a: { image: 5 } } },
  { services: { a: { image: ['a'] } } },
  { services: { a: { ...ok, labels: 'x=y' } } },
  { services: { a: { ...ok, labels: [1] } } },
  { services: { a: { ...ok, labels: { k: { nested: 1 } } } } },
  { services: { a: { ...ok, labels: { k: [1] } } } },
  { services: { a: { ...ok, labels: { 'dev.sitefile.site': 'yes' } } } },
  { services: { a: { ...ok, labels: { 'dev.sitefile.site': 1 } } } },
  { services: { a: { ...ok, labels: { 'dev.sitefile.site': null } } } },
  { services: { a: { ...ok, labels: ['dev.sitefile.site'] } } },
  { services: { a: { ...ok, labels: ['dev.sitefile.site=true', 'dev.sitefile.site=1'] } } },
  { services: { a: { ...ok, profiles: 'x' } } },
  { services: { a: { ...ok, profiles: [1] } } },
  { services: { a: { ...ok, profiles: [''] } } },
  { services: { a: { ...ok, depends_on: 'b' } } },
  { services: { a: { ...ok, depends_on: [{ b: 1 }] } } },
  { services: { a: { ...ok, depends_on: ['b'] } } },
  { services: { a: { ...ok, depends_on: { b: {} } }, c: ok } },
  { services: { a: { ...ok, depends_on: ['a'] } } },
  { services: { a: { ...ok, depends_on: ['b'] }, b: { ...ok, depends_on: ['c'] }, c: { ...ok, depends_on: ['b'] } } },
  { services: { z: ok, a: { ...ok, depends_on: ['z', 'b'] }, b: { ...ok, depends_on: { a: {} } } } },
];

/** One service each: what a site service asks for, or why it is refused. */
const services = [
  ok,
  { image: 'a:1', build: './ctx', volumes: ['./dist:/site'], restart: 'always', 'x-note': 1, environment: {}, labels: { other: 1, 'com.example': 'x' } },
  {},
  { labels: { 'dev.sitefile.site': 'true' } },
  // labels
  { ...ok, labels: { 'dev.sitefile.serve.spa': true } },
  { ...ok, labels: { 'dev.sitefile.serve.spa': 'false' } },
  { ...ok, labels: ['dev.sitefile.serve.spa=true', 'dev.sitefile.serve.isolate=true', 'dev.sitefile.serve.reload=true'] },
  { ...ok, labels: ['dev.sitefile.serve.spa=false', 'dev.sitefile.serve.spa=true'] },
  { ...ok, labels: { 'dev.sitefile.serve.isolate': 'require-corp', 'dev.sitefile.serve.reload': 'morph' } },
  { ...ok, labels: { 'dev.sitefile.serve.isolate': 'credentialless', 'dev.sitefile.serve.reload': 'full' } },
  { ...ok, labels: { 'dev.sitefile.serve.isolate': false, 'dev.sitefile.serve.reload': 'false' } },
  { ...ok, labels: { 'dev.sitefile.serve.spa': 'yes' } },
  { ...ok, labels: { 'dev.sitefile.serve.spa': 1 } },
  { ...ok, labels: ['dev.sitefile.serve.spa'] },
  { ...ok, labels: { 'dev.sitefile.serve.isolate': 'none' } },
  { ...ok, labels: { 'dev.sitefile.serve.reload': 'hot' } },
  { ...ok, labels: { 'dev.sitefile.serve.cors': 'true' } },
  { ...ok, labels: ['dev.sitefile.spa=true'] },
  { ...ok, labels: { 'dev.sitefilex': 'true', 'DEV.sitefile.x': 1 } },
  // ports
  { ...ok, ports: null },
  { ...ok, ports: [] },
  { ...ok, ports: [8080] },
  { ...ok, ports: ['80'] },
  { ...ok, ports: ['8080:80'] },
  { ...ok, ports: ['8080:80/tcp'] },
  { ...ok, ports: ['0.0.0.0:8080:80'] },
  { ...ok, ports: ['localhost:8080:80'] },
  { ...ok, ports: ['127.0.0.1::80'] },
  { ...ok, ports: [':80'] },
  { ...ok, ports: ['[::1]:8080:80'] },
  { ...ok, ports: ['[::1]::80'] },
  { ...ok, ports: [{ target: 80, published: 8080 }] },
  { ...ok, ports: [{ target: 80, published: '8081', host_ip: '0.0.0.0', protocol: 'tcp', mode: 'host' }] },
  { ...ok, ports: [{ target: 80, host_ip: '::1' }] },
  { ...ok, ports: [{ target: 80, published: '', host_ip: '[::1]' }] },
  { ...ok, ports: [{ target: 80 }] },
  { ...ok, ports: '8080:80' },
  { ...ok, ports: ['80:80', '81:81'] },
  { ...ok, ports: [-1] },
  { ...ok, ports: [80.5] },
  { ...ok, ports: [true] },
  { ...ok, ports: [['80']] },
  { ...ok, ports: [''] },
  { ...ok, ports: ['8000-8010:80'] },
  { ...ok, ports: ['8080:80/udp'] },
  { ...ok, ports: ['a:8080:80:90'] },
  { ...ok, ports: ['[::1]:80'] },
  { ...ok, ports: ['[::1]8080:80'] },
  { ...ok, ports: ['[::1:8080:80'] },
  { ...ok, ports: ['[::1]:1:2:3'] },
  { ...ok, ports: [':8080:80'] },
  { ...ok, ports: ['x:80'] },
  { ...ok, ports: ['8080:'] },
  { ...ok, ports: [{ published: 80.5 }] },
  { ...ok, ports: [{ published: '80-90' }] },
  { ...ok, ports: [{ published: 80, host_ip: 1 }] },
  { ...ok, ports: [{ published: 80, host_ip: '' }] },
  { ...ok, ports: [{ published: 80, protocol: 'udp' }] },
  { ...ok, ports: [{ published: 80, protocol: 6 }] },
  // volumes
  { volumes: ['./dist:/usr/share/nginx/html:ro'] },
  { volumes: ['../dist:/site'] },
  { volumes: ['/srv/site:/site'] },
  { volumes: ['.:/site'] },
  { volumes: [{ type: 'bind', source: './dist', target: '/site', read_only: true }] },
  { volumes: [{ source: '/srv/a:b', target: '/site' }] },
  { ...ok, volumes: [] },
  { ...ok, volumes: null },
  { volumes: './dist:/site' },
  { volumes: ['./a:/a', './b:/b'] },
  { volumes: ['./dist'] },
  { volumes: ['/data'] },
  { volumes: ['data:/site'] },
  { volumes: ['~/site:/site'] },
  { volumes: [7] },
  { volumes: [{ type: 'volume', source: './dist', target: '/site' }] },
  { volumes: [{ type: 'bind', source: 'data', target: '/site' }] },
  { volumes: [{ type: 'bind', target: '/site' }] },
  { volumes: [{ type: 1, source: './dist' }] },
  // build
  { build: './app' },
  { build: {} },
  { build: { context: '../app', dockerfile: 'Sitefile.prod', target: 'site', args: { A: 'b', N: 1, F: 1.5, T: true, E: null, S: '' }, cache_from: ['x'], 'x-y': 1, network: 'host' } },
  { build: { args: ['A=b', 'E', 'X=y=z'] } },
  { build: { context: null, dockerfile: null, target: null, args: null } },
  { build: '' },
  { build: 5 },
  { build: ['./app'] },
  { build: { context: '' } },
  { build: { context: 1 } },
  { build: { dockerfile: '' } },
  { build: { target: ['a'] } },
  { build: { args: 'A=b' } },
  { build: { args: [1] } },
  { build: { args: { A: ['b'] } } },
  { build: { args: { A: { b: 1 } } } },
];

const detail = (e, prefix) => {
  if (e?.code !== 'E_DATA' || !e.detail.startsWith(prefix)) throw e;
  return e.detail.slice(prefix.length);
};

const errors = files.map((file) => {
  try {
    parseComposeDefinition(file, 'c.yaml', '/d');
  } catch (e) {
    return { file, error: detail(e, 'c.yaml: ') };
  }
  throw new Error(`accepted: ${JSON.stringify(file)}`);
});

const sites = services.map((service) => {
  const file = parseComposeDefinition({ services: { s: service } }, 'c.yaml', '/d');
  try {
    const s = composeSite(file, file.services[0]);
    const build = s.build ? { context: s.build.context, recipe: s.build.recipe ?? null, target: s.build.target ?? null, args: s.build.args } : null;
    return { service, site: { image: s.image ?? null, build, folder: s.folder ?? null, publish: s.publish ?? null, spa: s.spa, isolate: s.isolate ?? null, reload: s.reload ?? null, ignored: s.ignored } };
  } catch (e) {
    return { service, error: detail(e, "c.yaml: service 's': ") };
  }
});

const lines = (list) => list.map((c) => `    ${JSON.stringify(c)}`).join(',\n');
writeFileSync(path.join(here, 'cases.json'), `{\n  "errors": [\n${lines(errors)}\n  ],\n  "sites": [\n${lines(sites)}\n  ]\n}\n`);
console.log(`${errors.length} files, ${sites.length} services`);

import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {test} from 'node:test';
import ts from 'typescript';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const files = dir => readdirSync(new URL('../' + dir, import.meta.url), {recursive: true})
  .filter(name => /\.tsx?$/.test(name) && !name.endsWith('.test.ts') && !name.startsWith('_generated/'));
const inventory = read('docs/cloudflare-migration-inventory.md');
const rows = inventory.split('\n').filter(line => line.startsWith('| '))
  .map(line => line.slice(1, -1).split('|').map(cell => cell.trim()));
const registrations = new Map(Object.entries({
  query: 'Q', mutation: 'M', action: 'A',
  internalQuery: 'IQ', internalMutation: 'IM', internalAction: 'IA',
}));
const contracts = rows.filter(([type]) => [...registrations.values()].includes(type));
const list = value => value === '—' || value === '无' ? [] : value.split(',').sort();
const field = (object, name) => object.properties.find(p => p.name?.text === name).initializer;

// Resolve the object spreads and shared validators used by reader and consultations.
// Reject unknown syntax so a refactor cannot silently drop fields from the inventory.
function parameters(object, declarations) {
  if (ts.isIdentifier(object)) object = declarations.get(object.text);
  assert.ok(object && ts.isObjectLiteralExpression(object), 'Expected a literal validator object');
  return object.properties.flatMap(p => {
    if (ts.isSpreadAssignment(p)) return parameters(p.expression, declarations);
    assert.ok(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p), p.getText());
    const optional = p.initializer && ts.isCallExpression(p.initializer) && p.initializer.expression.getText() === 'v.optional';
    return p.name.text + (optional ? '?' : '');
  }).sort();
}

const endpoints = [], routes = [], scheduled = [], limits = [];
for (const file of files('convex')) {
  const source = ts.createSourceFile(file, read('convex/' + file), ts.ScriptTarget.Latest, true);
  const declarations = new Map();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const variable of statement.declarationList.declarations) {
      declarations.set(variable.name.getText(), variable.initializer);
    }
  }
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText();
      if (registrations.has(callee)) {
        assert.ok(ts.isVariableDeclaration(node.parent), 'Review new registration in ' + file);
        const name = file.slice(0, -3) + '.' + node.parent.name.getText();
        endpoints.push([registrations.get(callee), name, parameters(field(node.arguments[0], 'args'), declarations)]);
      } else if (callee === 'http.route') {
        routes.push(['method', 'path'].map(name => field(node.arguments[0], name).text));
      } else if (/\.scheduler\.run(After|At)$/.test(callee)) {
        scheduled.push(node.arguments[1].getText().replace(/^internal\./, ''));
      }
    }
    if (ts.isNewExpression(node) && node.expression.getText() === 'RateLimiter') {
      for (const entry of node.arguments[1].properties) {
        const get = key => field(entry.initializer, key).text;
        assert.equal(get('kind'), 'token bucket');
        assert.equal(get('period'), '60000');
        limits.push([entry.name.text, get('rate'), get('capacity')]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

test('each registered function has an explicit signature, destination and acceptance check', () => {
  for (const [type, count] of Object.entries({Q: 28, M: 20, A: 4, IQ: 6, IM: 22, IA: 3})) {
    assert.equal(endpoints.filter(([kind]) => kind === type).length, count, 'Review inventory totals for ' + type);
  }
  const actual = contracts.map(([type, name, args, target, ...rest]) => {
    if (!type.startsWith('I')) assert.match(target, /^(GET|POST|PUT|DELETE|PATCH) \/api\/v1\/.+$/, name);
    assert.ok(target && (type.startsWith('I') ? !rest.length : rest.length === 2 && rest[1]), name);
    return [type, name, list(args)];
  });
  assert.deepEqual(actual.sort(), endpoints.slice().sort());
  const publicRoutes = contracts.filter(([type]) => !type.startsWith('I')).map(row => row[3]);
  assert.equal(new Set(publicRoutes).size, publicRoutes.length);
});

test('caller inventory includes both branches of conditional queries and mutations', () => {
  const callers = new Map();
  for (const file of files('src/components')) {
    const code = read('src/components/' + file);
    if (!code.includes('convex/_generated/api') && !/from ['"](?:\.\/chat-hooks|\.\/reader-hooks(?:-panels)?|\.\.\/social\/social-hooks|(?:\.\/|\.\.\/email\/)email-hooks)['"]/.test(code)) continue;
    for (const [, name] of code.matchAll(/\bapi\.(\w+\.\w+)\b/g)) {
      if (!callers.has(name)) callers.set(name, new Set());
      callers.get(name).add(file.split('/').at(-1).replace(/\.tsx?$/, ''));
    }
  }
  for (const [type, name, , , components] of contracts) {
    if (!type.startsWith('I')) assert.deepEqual(list(components), [...(callers.get(name) ?? [])].sort(), name);
  }
  for (const name of callers.keys()) assert.ok(contracts.some(row => row[1] === name), name);
});

test('HTTP verbs, direct scheduler jobs and per-user limits match source', () => {
  const http = rows.filter(([verb]) => /^(POST|GET|OPTIONS|DELETE|PATCH|PUT)$/.test(verb));
  assert.deepEqual(http.map(row => row.slice(0, 2)).sort(), routes.slice().sort());
  for (const [verb, , target, acceptance] of http) {
    assert.ok(target.startsWith(verb + ' /api/v1/') && acceptance);
  }
  const jobs = inventory.split('\n').find(line => line.startsWith('直接调度的入口'));
  assert.deepEqual([...jobs.matchAll(/`(\w+\.\w+)`/g)].map(m => m[1]).sort(), scheduled.slice().sort());
  assert.deepEqual(rows.filter(row => /^\d+$/.test(row[1])).sort(), limits.slice().sort());
});

test('Convex source only: application schema, mounted components, component tables and files are inventoried', () => {
  const tables = path => [...read(path).matchAll(/\b(\w+):\s*defineTable\(/g)].map(m => m[1]);
  const section = inventory.split('| 应用表 |')[1].split('\n\n')[0];
  const application = section.split('\n').slice(2).map(line => line.split('|')[1].trim());
  assert.deepEqual([...application, 'migrationBarrier'].sort(), tables('convex/schema.ts').sort());
  assert.ok(inventory.includes('`migrationBarrier`'));
  const components = [...read('convex/convex.config.ts').matchAll(/app\.use\((\w+)\)/g)].map(m => m[1]);
  assert.deepEqual(components.sort(), ['agent', 'rateLimiter']);
  const base = 'node_modules/@convex-dev/';
  for (const name of ['agent', 'rate-limiter']) {
    const version = JSON.parse(read(base + name + '/package.json')).version;
    assert.ok(inventory.includes('`@convex-dev/' + name + '` ' + version), name);
    for (const table of tables(base + name + '/src/component/schema.ts')) {
      assert.ok(inventory.includes('`' + table + '`'), table);
    }
  }
  const dimensions = read(base + 'agent/src/component/vector/tables.ts')
    .match(/const VectorDimensions = \[([^\]]+)\]/)[1].match(/\d+/g);
  for (const d of dimensions) assert.ok(inventory.includes('`embeddings_' + d + '`'), d);
  for (const table of ['_storage', '_scheduled_functions']) assert.ok(inventory.includes('`' + table + '`'));
});

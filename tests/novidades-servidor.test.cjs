// Interruptores do painel (novidades) conferidos no servidor: "apoiadores" e "todos" contam como ligado; desligada,
// ausente ou config ilegível, desligado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));
function load(file, dependencies) {
  const module = { exports: {} };
  const source = ts.transpileModule(fs.readFileSync(path.join(root, 'api/_lib', file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(source, { exports: module.exports, module, require: name => { if (!(name in dependencies)) throw Error(name); return dependencies[name]; } });
  return module.exports;
}
let config = {};
const N = load('novidadesServidor.ts', { './sistema': { lerConfig: async () => config } });
const com = (novidades) => { config = { apoiador: { novidades } }; };

test('apoiadores e todos contam como ligado; desligada e ausente, desligado', async () => {
  com([{ id: 'a', estado: 'apoiadores' }, { id: 'b', estado: 'todos' }, { id: 'c', estado: 'desligada' }]);
  assert.equal(await N.novidadeLigadaNoServidor({}, 'a'), true);
  assert.equal(await N.novidadeLigadaNoServidor({}, 'b'), true);
  assert.equal(await N.novidadeLigadaNoServidor({}, 'c'), false);
  assert.equal(await N.novidadeLigadaNoServidor({}, 'x'), false);
});

test('vários ids: todos precisam estar ligados (geral + parte)', async () => {
  com([{ id: 'financeiro', estado: 'todos' }, { id: 'financeiro-partida', estado: 'desligada' }]);
  assert.equal(await N.novidadeLigadaNoServidor({}, 'financeiro', 'financeiro-partida'), false);
  com([{ id: 'financeiro', estado: 'todos' }, { id: 'financeiro-partida', estado: 'apoiadores' }]);
  assert.equal(await N.novidadeLigadaNoServidor({}, 'financeiro', 'financeiro-partida'), true);
});

test('config sem a parte do apoiador ou falha na leitura: desligado', async () => {
  config = {};
  assert.equal(await N.novidadeLigadaNoServidor({}, 'a'), false);
  const falha = load('novidadesServidor.ts', { './sistema': { lerConfig: async () => { throw new Error('x'); } } });
  assert.equal(await falha.novidadeLigadaNoServidor({}, 'a'), false);
});

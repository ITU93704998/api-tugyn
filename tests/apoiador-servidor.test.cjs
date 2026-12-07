// Conferência do Tugyn Apoiador no servidor (RevenueCat, direito "apoiador"): usada antes de recursos pagos rodarem no
// servidor (ex.: lembretes de cobrança do financeiro). Na dúvida (sem chave, erro, resposta estranha), não libera.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));
function load(file, dependencies, env = {}) {
  const module = { exports: {} };
  const source = ts.transpileModule(fs.readFileSync(path.join(root, 'api/_lib', file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(source, { exports: module.exports, module, require: name => { if (!(name in dependencies)) throw Error(name); return dependencies[name]; }, JSON, Date, process: { env }, AbortSignal, encodeURIComponent });
  return module.exports;
}
const AGORA = Date.parse('2026-12-10T13:00:00Z');
const resposta = (corpo, ok = true) => async (url, init) => { resposta.ultima = { url, init }; return { ok, json: async () => corpo }; };
const comDireito = (expira, sandbox = false) => ({ subscriber: {
  entitlements: { apoiador: { expires_date: expira, product_identifier: 'apoiador_mensal' } },
  subscriptions: { apoiador_mensal: { is_sandbox: sandbox } },
} });
const A = load('apoiadorServidor.ts', {}, { REVENUECAT_SECRET_KEY: 'sk_teste' });

test('assinatura ativa: direito "apoiador" com validade no futuro', async () => {
  assert.equal(await A.assinaApoiador('org', resposta(comDireito('2026-12-30T00:00:00Z')), AGORA), true);
  assert.match(resposta.ultima.url, /subscribers\/org$/);
  assert.equal(resposta.ultima.init.headers.Authorization, 'Bearer sk_teste');
});

test('assinatura vencida ou sem o direito: não assina', async () => {
  assert.equal(await A.assinaApoiador('org', resposta(comDireito('2026-12-01T00:00:00Z')), AGORA), false);
  assert.equal(await A.assinaApoiador('org', resposta({ subscriber: { entitlements: {} } }), AGORA), false);
});

test('direito sem validade (vitalício) vale', async () => {
  assert.equal(await A.assinaApoiador('org', resposta(comDireito(null)), AGORA), true);
});

test('compra de teste (sandbox) só vale com REVENUECAT_PERMITIR_SANDBOX=sim', async () => {
  assert.equal(await A.assinaApoiador('org', resposta(comDireito('2026-12-30T00:00:00Z', true)), AGORA), false);
  const comSandbox = load('apoiadorServidor.ts', {}, { REVENUECAT_SECRET_KEY: 'sk_teste', REVENUECAT_PERMITIR_SANDBOX: 'sim' });
  assert.equal(await comSandbox.assinaApoiador('org', resposta(comDireito('2026-12-30T00:00:00Z', true)), AGORA), true);
});

test('sem chave, erro da consulta ou resposta estranha: null (não dá para saber; quem chama não libera)', async () => {
  const semChave = load('apoiadorServidor.ts', {}, {});
  assert.equal(await semChave.assinaApoiador('org', resposta(comDireito(null)), AGORA), null);
  assert.equal(await A.assinaApoiador('org', resposta({}, false), AGORA), null);
  assert.equal(await A.assinaApoiador('org', async () => { throw new Error('rede'); }, AGORA), null);
  assert.equal(await A.assinaApoiador('org', resposta(null), AGORA), null);
  assert.equal(await A.assinaApoiador('org', resposta(comDireito('não é data')), AGORA), false);
});

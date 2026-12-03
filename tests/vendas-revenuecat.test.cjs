// Painel › Visão geral › Vendas: números somados do RevenueCat (API v2).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root] }));
const anterior = require.extensions['.ts'];
require.extensions['.ts'] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, filename);
};
const V = require(path.join(root, 'api/_lib/vendasRevenueCat.ts'));
if (anterior) require.extensions['.ts'] = anterior;
else delete require.extensions['.ts'];

const AGORA = Date.UTC(2026, 11, 3, 15);
const resposta = (corpo, ok = true, status = 200) => Promise.resolve({ ok, status, json: async () => corpo });
const OVERVIEW = { metrics: [
  { id: 'revenue', value: 1284.5 }, { id: 'mrr', value: '642.1' }, { id: 'active_subscriptions', value: 131 },
  { id: 'active_trials', value: 12 }, { id: 'new_customers', value: 37 }, { id: 'active_users', value: 4812 },
  { id: 'desconhecida', value: 9 }, { id: 'mrr_falso', value: -1 },
] };

test('sem chave ou sem projeto: não consulta e avisa que falta configurar', async () => {
  V.limparCacheVendas();
  let chamou = false;
  const r = await V.carregarVendas({ agora: AGORA, chave: '', projeto: 'proj1', buscar: () => { chamou = true; return resposta({}); } });
  assert.equal(r.configurado, false);
  assert.equal(chamou, false);
  const r2 = await V.carregarVendas({ agora: AGORA, chave: 'sk', projeto: '../x', buscar: () => { chamou = true; return resposta({}); } });
  assert.equal(r2.configurado, false);
  assert.equal(chamou, false);
});

test('lê as métricas conhecidas e o gráfico mensal nos dois formatos', () => {
  assert.deepEqual(V.lerMetricas(OVERVIEW), { revenue: 1284.5, mrr: 642.1, active_subscriptions: 131, active_trials: 12, new_customers: 37, active_users: 4812 });
  const objetos = V.lerMeses({ values: [
    { cohort: Date.UTC(2026, 10, 1) / 1000, measure: 0, value: 1088.7 },
    { cohort: Date.UTC(2026, 10, 1) / 1000, measure: 1, value: 99 },
    { cohort: Date.UTC(2026, 11, 1) / 1000, measure: 0, value: 120.25, incomplete: true },
  ] });
  assert.deepEqual(objetos, [{ mes: Date.UTC(2026, 10, 1), valor: 1088.7, incompleto: false }, { mes: Date.UTC(2026, 11, 1), valor: 120.25, incompleto: true }]);
  const pares = V.lerMeses({ values: [['2026-10-01', 500], ['2026-10-15', 20], ['lixo', 1], ['2026-11-01', -5]] });
  assert.deepEqual(pares, [{ mes: Date.UTC(2026, 9, 1), valor: 520, incompleto: false }]);
  assert.deepEqual(V.lerMeses(null), []);
});

test('consulta com a chave no cabeçalho, em reais, e guarda 10 minutos', async () => {
  V.limparCacheVendas();
  const urls = [];
  const buscar = (url, init) => { urls.push(url); assert.equal(init.headers.Authorization, 'Bearer sk_teste'); return resposta(url.includes('/charts/') ? { values: [] } : OVERVIEW); };
  const r = await V.carregarVendas({ agora: AGORA, chave: 'sk_teste', projeto: 'proj1', buscar });
  assert.equal(r.configurado, true);
  assert.equal(r.metricas.revenue, 1284.5);
  assert.equal(r.parcial, false);
  assert.ok(urls.every((u) => u.startsWith('https://api.revenuecat.com/v2/projects/proj1/') && u.includes('currency=BRL')));
  await V.carregarVendas({ agora: AGORA + 5 * 60_000, chave: 'sk_teste', projeto: 'proj1', buscar });
  assert.equal(urls.length, 2);
  await V.carregarVendas({ agora: AGORA + 5 * 60_000, chave: 'sk_teste', projeto: 'proj1', buscar, atualizar: true });
  assert.equal(urls.length, 4);
});

test('uma parte falhou: devolve o resto marcado como parcial; tudo falhou: erro', async () => {
  V.limparCacheVendas();
  const r = await V.carregarVendas({ agora: AGORA, chave: 'sk', projeto: 'p', buscar: (url) => (url.includes('/charts/') ? resposta({}, false, 429) : resposta(OVERVIEW)) });
  assert.equal(r.parcial, true);
  assert.equal(r.metricas.mrr, 642.1);
  V.limparCacheVendas();
  await assert.rejects(V.carregarVendas({ agora: AGORA, chave: 'sk', projeto: 'p', buscar: () => Promise.reject(new Error('rede')) }));
});

test('código do endereço do RevenueCat vira o id da API v2', () => {
  assert.equal(V.idDoProjeto('4e6e6277'), 'proj4e6e6277');
  assert.equal(V.idDoProjeto(' proj4e6e6277 '), 'proj4e6e6277');
  assert.equal(V.idDoProjeto(''), '');
});

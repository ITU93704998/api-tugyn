// Contador de partidas criadas (botão "Criar partida" → api/ad-events → painel › Estatísticas).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));
const source = ts.transpileModule(fs.readFileSync(path.join(root, 'api/_lib/partidasCriadas.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const module_ = { exports: {} };
vm.runInNewContext(source, { exports: module_.exports, module: module_, require: () => ({}), Date, Intl, Set, Map, Object, Number, String, Math });
const M = module_.exports;
const j = (v) => JSON.parse(JSON.stringify(v));

// Quarta-feira, 02/12/2026, 02h UTC = 01/12 23h em Brasília (o dia é o de Brasília).
const AGORA = Date.parse('2026-12-02T02:00:00Z');

test('dia e meses seguem o fuso de Brasília', () => {
  assert.equal(M.diaEmBrasilia(AGORA), '2026-12-01');
  assert.deepEqual(j(M.mesesParaLer(AGORA)), ['2026-12', '2026-11', '2026-10', '2026-09']);
  assert.equal(M.mesDeslocado('2026-01-15', -1), '2025-12');
});

test('envio: aceita dias da janela, ignora futuro e antigos, recusa formato errado', () => {
  const r = M.parsePartidasCriadas({ '2026-12-01': 2, '2026-11-20': 1, '2026-12-02': 5, '2026-09-01': 3 }, AGORA);
  assert.equal(r.ok, true);
  assert.deepEqual(j(r.dias), [{ dia: '2026-12-01', total: 2 }, { dia: '2026-11-20', total: 1 }]);
  assert.equal(M.parsePartidasCriadas({}, AGORA).ok, false);
  assert.equal(M.parsePartidasCriadas([], AGORA).ok, false);
  assert.equal(M.parsePartidasCriadas({ '2026-12-01': 0 }, AGORA).ok, false);
  assert.equal(M.parsePartidasCriadas({ '2026-12-01': 1.5 }, AGORA).ok, false);
  assert.equal(M.parsePartidasCriadas({ '2026-12-01': 501 }, AGORA).ok, false);
  assert.equal(M.parsePartidasCriadas({ 'ontem': 1 }, AGORA).ok, false);
});

test('resumo: hoje, 7, 30 e 90 dias a partir dos documentos mensais', () => {
  const meses = {
    '2026-12': { dias: { '01': 3 } },
    '2026-11': { dias: { '30': 2, '25': 4, '01': 1, xx: 'lixo' } },
    '2026-09': { dias: { '02': 9, '01': 7 } },
  };
  const r = M.resumirPartidasCriadas(meses, AGORA);
  assert.equal(r.porDia.length, 90);
  assert.equal(r.porDia[89].dia, '2026-12-01');
  assert.equal(r.porDia[0].dia, '2026-09-03');
  assert.deepEqual([r.hoje, r.semana, r.mes, r.tresMeses], [3, 9, 9, 10]);
});

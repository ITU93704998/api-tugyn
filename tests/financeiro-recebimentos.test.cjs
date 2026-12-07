// Recebimentos da partida (financeiro da turma): validação do que o app manda no envio e assinatura estável.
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
  vm.runInNewContext(source, { exports: module.exports, module, require: name => { if (!(name in dependencies)) throw Error(name); return dependencies[name]; }, JSON });
  return module.exports;
}
const validation = { isSafeUid: v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) };
const { parseRecebimentos, assinaturaRecebimentos, mensalidadesDaPartida, normalizarRecebimentos } = load('financeiroRecebimentos.ts', { './validation': validation });

const diaria = { participanteId: 'ana', nome: 'Ana', tipo: 'diaria', mes: null, valor: 2000, forma: 'pix' };
const convidado = { participanteId: null, nome: 'Zé', tipo: 'convidado', mes: null, valor: 2500, forma: 'dinheiro' };
const mensal = { participanteId: 'bia', nome: 'Bia', tipo: 'mensalidade', mes: '2026-12', valor: 9000, forma: 'pix' };
const ok = (v) => { const r = parseRecebimentos(v); assert.equal(r.ok, true, r.error); return r.value; };
const recusa = (v) => assert.equal(parseRecebimentos(v).ok, false);

test('sem recebimentos (app antigo): null, sem mexer no financeiro', () => {
  assert.equal(ok(undefined), null);
  assert.equal(ok(null), null);
});

test('lista válida passa inteira, convidado sem conta incluído', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(ok([diaria, convidado, mensal]))), [diaria, convidado, mensal]);
  assert.deepEqual(JSON.parse(JSON.stringify(ok([]))), []);
});

test('nome é cortado em 60 caracteres', () => {
  assert.equal(ok([{ ...convidado, nome: 'x'.repeat(80) }])[0].nome.length, 60);
});

test('limites: no máximo 60 itens e valores inteiros de 0 a 100000', () => {
  recusa(Array.from({ length: 61 }, () => diaria));
  ok(Array.from({ length: 60 }, () => diaria));
  recusa([{ ...diaria, valor: 100001 }]);
  recusa([{ ...diaria, valor: -1 }]);
  recusa([{ ...diaria, valor: 10.5 }]);
  recusa('não é lista');
  recusa([null]);
});

test('mensalidade precisa de membro e de mês válido', () => {
  recusa([{ ...mensal, participanteId: null }]);
  recusa([{ ...mensal, mes: '2026-13' }]);
  recusa([{ ...mensal, mes: null }]);
});

test('diária precisa de membro; tipo e forma desconhecidos são recusados', () => {
  recusa([{ ...diaria, participanteId: null }]);
  recusa([{ ...diaria, participanteId: '../x' }]);
  recusa([{ ...diaria, tipo: 'gorjeta' }]);
  recusa([{ ...diaria, forma: 'boleto' }]);
});

test('assinatura não depende da ordem e muda com o conteúdo', () => {
  assert.equal(assinaturaRecebimentos([diaria, convidado]), assinaturaRecebimentos([convidado, diaria]));
  assert.notEqual(assinaturaRecebimentos([diaria]), assinaturaRecebimentos([{ ...diaria, valor: 2500 }]));
  assert.notEqual(assinaturaRecebimentos([diaria]), assinaturaRecebimentos([]));
});

test('mensalidades da partida: só os itens de mensalidade', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(mensalidadesDaPartida([diaria, convidado, mensal]))), [{ participanteId: 'bia', mes: '2026-12', valor: 9000, forma: 'pix' }]);
});

// ─── Normalização no servidor: valores da turma, mês da partida, só membros ──
const CTX = (extra = {}) => ({
  config: { mensalidade: 9000, diaria: 2000, convidado: 2500 },
  membros: new Set(['ana', 'bia']),
  mensalistas: new Set(['bia']),
  mes: '2026-12',
  antes: [],
  ...extra,
});
const norm = (itens, ctx) => JSON.parse(JSON.stringify(normalizarRecebimentos(itens, CTX(ctx))));

test('normalizar: o valor vem da configuração da turma, não do app', () => {
  assert.deepEqual(norm([{ ...diaria, valor: 99999 }, { ...convidado, valor: 1 }, { ...mensal, valor: 5 }]).map((r) => r.valor), [2000, 2500, 9000]);
});

test('normalizar: a mensalidade é sempre do mês da partida', () => {
  assert.equal(norm([{ ...mensal, mes: '2025-01' }])[0].mes, '2026-12');
});

test('normalizar: mensalidade de quem não é mensalista vira diária', () => {
  assert.deepEqual(norm([{ ...mensal, participanteId: 'ana', nome: 'Ana' }]), [{ participanteId: 'ana', nome: 'Ana', tipo: 'diaria', mes: null, valor: 2000, forma: 'pix' }]);
});

test('normalizar: diária ou mensalidade de quem não é da turma sai da lista', () => {
  assert.deepEqual(norm([{ ...diaria, participanteId: 'zeca' }, { ...mensal, participanteId: 'zeca' }]), []);
});

test('normalizar: num reenvio, o item que já estava gravado mantém o valor gravado', () => {
  const antes = [{ ...diaria, valor: 1500 }, { ...convidado, valor: 2000 }, { ...mensal, valor: 8000 }];
  const config = { mensalidade: 9500, diaria: 2200, convidado: 2600 };
  assert.deepEqual(norm([{ ...diaria, forma: 'dinheiro' }, convidado, mensal, { ...convidado, nome: 'Novo' }], { antes, config }).map((r) => r.valor), [1500, 2000, 8000, 2600]);
});

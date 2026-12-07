// Financeiro da turma (fase 3): lembretes de cobrança da mensalidade (push diário às 10h).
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
  vm.runInNewContext(source, { exports: module.exports, module, require: name => { if (!(name in dependencies)) throw Error(name); return dependencies[name]; }, JSON, Intl, Date, Math, Number, String, Set, Map, Promise, console });
  return module.exports;
}
const limpo = (v) => JSON.parse(JSON.stringify(v));
const validation = { isSafeUid: v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) };
const enviados = [];
const idsConferidos = [];
const pushEnvio = { enviarAviso: async (_db, aviso) => { enviados.push(aviso); return { enviados: aviso.recipientUids.length }; } };
const L = load('financeiroLembretes.ts', { './validation': validation, './pushEnvio': pushEnvio, './apoiadorServidor': { assinaApoiador: async () => null }, './novidadesServidor': { novidadeLigadaNoServidor: async (_db, ...ids) => { idsConferidos.push(ids); return true; } } });

// ─── Quando avisar ──────────────────────────────────────────────────────────
test('momento: 2 dias antes, no dia e 3 dias depois; fora disso, nada', () => {
  assert.deepEqual(limpo(L.momentoDoLembrete('2026-12-08', 10)), { momento: 'antes', mes: '2026-12' });
  assert.deepEqual(limpo(L.momentoDoLembrete('2026-12-10', 10)), { momento: 'dia', mes: '2026-12' });
  assert.deepEqual(limpo(L.momentoDoLembrete('2026-12-13', 10)), { momento: 'depois', mes: '2026-12' });
  for (const dia of ['2026-12-07', '2026-12-09', '2026-12-11', '2026-12-12', '2026-12-14']) assert.equal(L.momentoDoLembrete(dia, 10), null);
});

test('momento: vencimento dia 1 avisa "antes" no fim do mês anterior, com o mês do vencimento', () => {
  assert.deepEqual(limpo(L.momentoDoLembrete('2026-11-29', 1)), { momento: 'antes', mes: '2026-12' });
  assert.deepEqual(limpo(L.momentoDoLembrete('2026-12-30', 1)), { momento: 'antes', mes: '2027-01' });
  assert.deepEqual(limpo(L.momentoDoLembrete('2027-02-27', 1)), { momento: 'antes', mes: '2027-03' });
});

test('momento: vencimento dia 28 avisa "depois" no começo do mês seguinte, com o mês do vencimento', () => {
  assert.deepEqual(limpo(L.momentoDoLembrete('2026-12-31', 28)), { momento: 'depois', mes: '2026-12' });
  assert.deepEqual(limpo(L.momentoDoLembrete('2027-03-03', 28)), { momento: 'depois', mes: '2027-02' });
  assert.deepEqual(limpo(L.momentoDoLembrete('2027-01-01', 26)), null);
});

test('texto: valor, turma e vencimento', () => {
  const [t1, c1] = L.textoDoLembrete('antes', 'Quinta FC', 9000, '10/12');
  assert.match(t1, /Mensalidade/);
  assert.match(c1, /Quinta FC/);
  assert.match(c1, /R\$\s?90,00/);
  assert.match(c1, /10\/12/);
  assert.match(L.textoDoLembrete('depois', 'Quinta FC', 9000, '10/12')[1], /venceu/);
});

test('aviso: um por turma e momento, sem repetir pessoas, abre "Meus pagamentos"', () => {
  const a = limpo(L.avisoDoLembrete('t1', '2026-12', 'dia', ['ana', 'bia', 'ana'], 'Título', 'Texto'));
  assert.equal(a.evento, 'financeiro_lembrete');
  assert.equal(a.dedupeKey, 'fin_lembrete_t1_2026-12_dia');
  assert.deepEqual(a.recipientUids, ['ana', 'bia']);
  assert.deepEqual(a.draft.data, { tipo: 'financeiro_lembrete', turmaId: 't1' });
  assert.equal(L.avisoDoLembrete('t1', '2026-12', 'dia', [], 'T', 'X'), null);
});

// ─── Rotina diária com Firestore falso ─────────────────────────────────────
const HOJE = Date.parse('2026-12-10T10:00:00-03:00');
const DIA = 86_400_000;
function fakeDb(docs) {
  const snap = (p) => ({ id: p.split('/').pop(), exists: docs.has(p), data: () => docs.get(p), get: (k) => docs.get(p)?.[k], ref: ref(p) });
  const ref = (p) => {
    const partes = p.split('/');
    return { id: partes[partes.length - 1], path: p, get: async () => snap(p),
      parent: { id: partes[partes.length - 2], parent: partes.length > 2 ? ref(partes.slice(0, -2).join('/')) : null } };
  };
  const consulta = (filtro, filtros = []) => ({
    where: (campo, op, valor) => consulta(filtro, [...filtros, [campo, valor]]),
    get: async () => {
      const lista = [...docs.keys()].filter(filtro).filter((p) => filtros.every(([c, v]) => docs.get(p)?.[c] === v)).map(snap);
      return { docs: lista, size: lista.length, empty: !lista.length };
    },
  });
  return {
    doc: (p) => ref(p),
    collection: (p) => consulta((k) => k.startsWith(p + '/') && k.split('/').length === p.split('/').length + 1),
    collectionGroup: (nome) => consulta((k) => k.split('/').at(-2) === nome),
  };
}
const CFG = { ativo: true, mensalidade: 9000, vencimentoDia: 10, diaria: 2000, convidado: 2500, chavePix: '', recebedor: '', saldoInicial: 0, caixaAberto: false, lembretes: true };
const turmaBase = (extra = {}) => new Map(Object.entries({
  'turmas/t1': { nome: 'Quinta FC', creatorId: 'org', participantes: ['org', 'ana', 'bia', 'caio'], status: 'ativa' },
  'turmas/t1/financeiro/config': CFG,
  'turmas/t1/financeiroMembros/ana': { tipo: 'mensalista' },
  'turmas/t1/financeiroMembros/bia': { tipo: 'mensalista' },
  'turmas/t1/financeiroMembros/caio': { tipo: 'isento' },
  'turmas/t1/financeiroMembros/org': { tipo: 'mensalista' },
  'turmas/t1/financeiroMembros/saiu': { tipo: 'mensalista' },
  'turmas/t1/mensalidades/2026-12_bia': { participanteId: 'bia', mes: '2026-12', pago: true },
  ...extra,
}));
// O servidor confere a assinatura do organizador (RevenueCat) e a novidade "financeiro" do painel.
let consultas = [];
const opcoes = (assinantes = { org: true }, novidade = 'apoiadores') => ({
  ligado: async () => novidade === 'apoiadores' || novidade === 'todos',
  assina: async (uid) => { consultas.push(uid); return uid in assinantes ? assinantes[uid] : false; },
});
const rodar = async (docs, agora = HOJE, op = opcoes()) => { enviados.length = 0; consultas = []; const r = await L.lembretesFinanceiro(fakeDb(docs), agora, op); return { r: limpo(r), avisos: limpo(enviados) }; };

test('rotina: no dia do vencimento avisa só o mensalista que deve (nem quem pagou, nem isento, nem o organizador, nem quem saiu)', async () => {
  const { r, avisos } = await rodar(turmaBase());
  assert.equal(avisos.length, 1);
  assert.deepEqual(avisos[0].recipientUids, ['ana']);
  assert.equal(avisos[0].dedupeKey, 'fin_lembrete_t1_2026-12_dia');
  assert.deepEqual(r, { turmas: 1, avisos: 1, pessoas: 1, semAssinatura: 0 });
});

test('rotina: fora dos 3 momentos não lê nada da turma além da config e não avisa', async () => {
  const { avisos } = await rodar(turmaBase(), HOJE + DIA);
  assert.equal(avisos.length, 0);
});

test('rotina: financeiro desligado ou turma encerrada não avisam', async () => {
  for (const extra of [
    { 'turmas/t1/financeiro/config': { ...CFG, ativo: false } },
    { 'turmas/t1': { nome: 'Quinta FC', creatorId: 'org', participantes: ['org', 'ana'], status: 'encerrada' } },
    { 'turmas/t1': { nome: 'Quinta FC', creatorId: 'org', participantes: ['org', 'ana'], status: 'ativa', encerradaPor: 'moderacao' } },
  ]) {
    const { avisos } = await rodar(turmaBase(extra));
    assert.equal(avisos.length, 0, JSON.stringify(extra));
  }
});

test('rotina: só documentos "config" dentro de turmas contam', async () => {
  const docs = turmaBase({ 'outra/x/financeiro/config': { ...CFG }, 'turmas/t1/financeiro/outro': { ...CFG } });
  const { avisos } = await rodar(docs);
  assert.equal(avisos.length, 1);
});

test('rotina: todos pagaram, nenhum aviso', async () => {
  const { avisos } = await rodar(turmaBase({ 'turmas/t1/mensalidades/2026-12_ana': { participanteId: 'ana', mes: '2026-12', pago: true } }));
  assert.equal(avisos.length, 0);
});

test('rotina: organizador sem assinatura (ou que não deu para conferir) não manda lembrete, mesmo com o campo ligado', async () => {
  for (const assinantes of [{ org: false }, { org: null }, {}]) {
    const { avisos, r } = await rodar(turmaBase(), HOJE, opcoes(assinantes));
    assert.equal(avisos.length, 0, JSON.stringify(assinantes));
    assert.equal(r.semAssinatura, 1);
  }
});

test('rotina: novidade "financeiro" desligada no painel não manda nada nem consulta assinatura', async () => {
  for (const estado of ['desligada', null]) {
    const { avisos } = await rodar(turmaBase(), HOJE, opcoes({ org: true }, estado));
    assert.equal(avisos.length, 0);
    assert.deepEqual(consultas, []);
  }
  const { avisos } = await rodar(turmaBase(), HOJE, opcoes({ org: true }, 'todos'));
  assert.equal(avisos.length, 1);
});

test('rotina: a assinatura é conferida uma vez por organizador e só nas turmas com lembrete no dia', async () => {
  const docs = turmaBase({
    'turmas/t2': { nome: 'Sábado', creatorId: 'org', participantes: ['org', 'ana'], status: 'ativa' },
    'turmas/t2/financeiro/config': CFG,
    'turmas/t2/financeiroMembros/ana': { tipo: 'mensalista' },
    'turmas/t3': { nome: 'Outra', creatorId: 'zeca', participantes: ['zeca', 'ana'], status: 'ativa' },
    'turmas/t3/financeiro/config': { ...CFG, vencimentoDia: 20 },
  });
  const { avisos } = await rodar(docs);
  assert.equal(avisos.length, 2);
  assert.deepEqual(consultas, ['org']);
});

test('rotina: muitas turmas são processadas em lotes paralelos (no máximo 10 ao mesmo tempo), todas avisadas', async () => {
  const extra = {};
  for (let i = 0; i < 25; i++) {
    extra[`turmas/x${i}`] = { nome: `T${i}`, creatorId: `org${i}`, participantes: [`org${i}`, 'ana'], status: 'ativa' };
    extra[`turmas/x${i}/financeiro/config`] = CFG;
    extra[`turmas/x${i}/financeiroMembros/ana`] = { tipo: 'mensalista' };
  }
  let agora = 0, maximo = 0;
  const op = {
    novidade: async () => 'todos',
    assina: async () => { agora++; maximo = Math.max(maximo, agora); await new Promise((r) => setTimeout(r, 5)); agora--; return true; },
  };
  enviados.length = 0;
  const r = limpo(await L.lembretesFinanceiro(fakeDb(new Map(Object.entries(extra))), HOJE, op));
  assert.equal(r.avisos, 25);
  assert.ok(maximo > 1 && maximo <= 10, `máximo ${maximo}`);
});

test('rotina: sem opção, confere no painel os interruptores "financeiro" e "financeiro-lembretes"', async () => {
  idsConferidos.length = 0;
  enviados.length = 0;
  await L.lembretesFinanceiro(fakeDb(turmaBase()), HOJE, { assina: async () => true });
  assert.deepEqual(limpo(idsConferidos), [['financeiro', 'financeiro-lembretes']]);
  assert.equal(enviados.length, 1);
});

test('momento com termos por mês: "depois" do mês passado usa o vencimento e o valor que valiam naquele mês', () => {
  // Em dezembro o vencimento mudou de 28 para 10; o lembrete "3 dias depois" de novembro (venceu dia 28) sai em 01/12.
  const cfg = { mensalidade: 12000, vencimentoDia: 10, termosAnteriores: { '2026-11': { mensalidade: 9000, vencimentoDia: 28 } } };
  assert.deepEqual(limpo(L.lembreteDoDia('2026-12-01', cfg)), { momento: 'depois', mes: '2026-11', mensalidade: 9000, vencimentoDia: 28 });
  assert.deepEqual(limpo(L.lembreteDoDia('2026-12-08', cfg)), { momento: 'antes', mes: '2026-12', mensalidade: 12000, vencimentoDia: 10 });
  assert.equal(L.lembreteDoDia('2026-11-28', { mensalidade: 12000, vencimentoDia: 10 }), null, 'sem termos: só o vencimento atual');
  assert.equal(L.lembreteDoDia('2026-12-01', { ...cfg, termosAnteriores: { '2026-11': { mensalidade: 'x', vencimentoDia: 28 } } }), null, 'termo inválido é ignorado');
});

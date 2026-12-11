// Lista de espera do Jogo do dia: quem sobe quando abre vaga (puro) e a promoção numa transação (Cloud Function).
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
const L = require(path.join(root, 'api/_lib/listaDeEspera.ts'));
if (anterior) require.extensions['.ts'] = anterior;
else delete require.extensions['.ts'];

// 07/12/2026 19:00 em Brasília = 22:00 UTC; o jogo é às 20:00.
const AGORA = Date.parse('2026-12-07T22:00:00Z');
const ts_ = (ms) => ({ toMillis: () => ms });
const c = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`u${i}`, { nome: `U${i}`, urlPhoto: '', em: ts_(i) }]));
const jogo = (extra = {}) => ({ dia: '2026-12-07', horario: '20:00', status: 'aberta', expiraEm: ts_(AGORA + 3 * 3600_000), vagas: 3, confirmados: c(2), espera: { b: { nome: 'B', urlPhoto: '', em: ts_(20) }, a: { nome: 'A', urlPhoto: 'f', em: ts_(10) } }, ...extra });

test('planejar: sobe o primeiro da fila quando há vaga', () => {
  assert.deepEqual(L.planejarPromocao(jogo(), AGORA), ['a']);
});

test('planejar: completa várias vagas, respeitando quem foi colocado em 1º', () => {
  const j = jogo({ vagas: 5, espera: { a: { nome: 'A', em: ts_(10) }, b: { nome: 'B', em: ts_(20) }, z: { nome: 'Z', em: ts_(99), prioridadeEm: ts_(50) } } });
  assert.deepEqual(L.planejarPromocao(j, AGORA), ['z', 'a', 'b']);
});

test('planejar: sem limite de vagas (o organizador tirou o limite com gente esperando), sobem todos da fila', () => {
  assert.deepEqual(L.planejarPromocao(jogo({ vagas: undefined }), AGORA), ['a', 'b']);
  assert.deepEqual(L.planejarPromocao(jogo({ vagas: undefined, status: 'encerrada' }), AGORA), []);
  assert.deepEqual(L.planejarPromocao(jogo({ vagas: undefined }), Date.parse('2026-12-07T23:00:00Z')), [], 'depois do horário ninguém sobe');
});

test('planejar: nada cheio, vagas baixadas, partida encerrada, depois do horário, vencida ou fila vazia', () => {
  assert.deepEqual(L.planejarPromocao(jogo({ vagas: 2 }), AGORA), []);
  assert.deepEqual(L.planejarPromocao(jogo({ vagas: 2, confirmados: c(4) }), AGORA), []);
  assert.deepEqual(L.planejarPromocao(jogo({ status: 'encerrada' }), AGORA), []);
  assert.deepEqual(L.planejarPromocao(jogo(), Date.parse('2026-12-07T23:00:00Z')), [], 'às 20:00 de Brasília o jogo começou');
  assert.deepEqual(L.planejarPromocao(jogo({ horario: '', expiraEm: ts_(AGORA - 1) }), AGORA), []);
  assert.deepEqual(L.planejarPromocao(jogo({ espera: {} }), AGORA), []);
});

test('planejar: quem já está confirmado não sobe de novo (e não ocupa a vaga de outro)', () => {
  const j = jogo({ espera: { u0: { nome: 'U0', em: ts_(1) }, a: { nome: 'A', em: ts_(10) } } });
  assert.deepEqual(L.planejarPromocao(j, AGORA), ['a']);
});

/** Firestore de mentira com um documento e transações serializadas; entende "a.b" e os sentinelas do admin. */
const clonar = (v) => (Array.isArray(v) ? v.slice() : v && typeof v === 'object' && typeof v.toMillis !== 'function' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonar(x)])) : v);
const MEMBROS = ['dono', 'a', 'b', 'z', ...Array.from({ length: 10 }, (_, i) => `u${i}`)];
const banco = (dados, turma = { participantes: MEMBROS, status: 'ativa' }) => {
  const docs = { 'turmas/t1/jogos/20261207': clonar(dados) };
  if (turma) docs['turmas/t1'] = clonar(turma);
  let fila = Promise.resolve();
  const aplicar = (doc, mudancas) => {
    for (const [k, v] of Object.entries(mudancas)) {
      const [a, b] = k.split('.');
      const nome = v && v.constructor ? v.constructor.name : '';
      if (/Delete/.test(nome) || (v && v.methodName === 'FieldValue.delete')) { delete doc[a][b]; continue; }
      const valor = v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, vv && /Transform|Sentinel|ServerTimestamp/.test(vv.constructor?.name || '') ? ts_(AGORA) : vv])) : v;
      if (b) { doc[a] = doc[a] || {}; doc[a][b] = valor; } else doc[a] = valor;
    }
  };
  return {
    docs,
    doc: (p) => ({ path: p }),
    runTransaction: (fn) => {
      const vez = fila.then(() => fn({
        get: async (ref) => ({ exists: ref.path in docs, data: () => clonar(docs[ref.path]) }),
        update: (ref, m) => aplicar(docs[ref.path], m),
      }));
      fila = vez.catch(() => {});
      return vez;
    },
  };
};

test('promover: move da fila para a lista com "subiu da fila" e apaga a entrada', async () => {
  const db = banco(jogo());
  assert.deepEqual(await L.promoverListaDeEspera(db, 't1', '20261207', AGORA), ['a']);
  const d = db.docs['turmas/t1/jogos/20261207'];
  assert.equal(d.confirmados.a.daEspera, true);
  assert.equal(d.confirmados.a.nome, 'A');
  assert.equal(d.confirmados.a.urlPhoto, 'f');
  assert.equal('a' in d.espera, false);
  assert.equal('b' in d.espera, true);
});

test('promover: duas chamadas ao mesmo tempo (duas desistências) promovem uma vez só', async () => {
  const db = banco(jogo());
  const [x, y] = await Promise.all([L.promoverListaDeEspera(db, 't1', '20261207', AGORA), L.promoverListaDeEspera(db, 't1', '20261207', AGORA)]);
  assert.deepEqual([...x, ...y], ['a']);
  assert.equal(Object.keys(db.docs['turmas/t1/jogos/20261207'].confirmados).length, 3);
});

test('promover: documento que não existe ou id de dia inválido não faz nada', async () => {
  const db = banco(jogo());
  assert.deepEqual(await L.promoverListaDeEspera(db, 't1', '20261208', AGORA), []);
  assert.deepEqual(await L.promoverListaDeEspera(db, '../x', '20261207', AGORA), []);
});

test('planejar: quem não é mais membro da turma não sobe (o próximo da fila fica com a vaga)', () => {
  assert.deepEqual(L.planejarPromocao(jogo(), AGORA, new Set(['b'])), ['b']);
  assert.deepEqual(L.planejarPromocao(jogo(), AGORA, new Set()), []);
});

test('promover: ex-membro na fila é pulado e sai da fila; o seguinte sobe', async () => {
  const db = banco(jogo(), { participantes: ['dono', 'b', 'u0', 'u1'], status: 'ativa' });
  assert.deepEqual(await L.promoverListaDeEspera(db, 't1', '20261207', AGORA), ['b']);
  const d = db.docs['turmas/t1/jogos/20261207'];
  assert.equal(d.confirmados.a, undefined, 'quem saiu não entra');
  assert.equal(d.espera.a, undefined, 'e sai da fila');
  assert.equal(d.confirmados.b.daEspera, true);
});

test('promover: turma encerrada, moderada ou apagada não promove ninguém', async () => {
  for (const turma of [{ participantes: MEMBROS, status: 'encerrada' }, { participantes: MEMBROS, ativo: false }, null]) {
    const db = banco(jogo(), turma);
    assert.deepEqual(await L.promoverListaDeEspera(db, 't1', '20261207', AGORA), [], JSON.stringify(turma));
  }
});

test('promover: a hora é lida dentro da transação (uma repetição depois do início do jogo não promove)', async () => {
  const db = banco(jogo());
  let chamadas = 0;
  const relogio = () => { chamadas++; return Date.parse('2026-12-07T23:00:01Z'); };
  assert.deepEqual(await L.promoverListaDeEspera(db, 't1', '20261207', relogio), []);
  assert.ok(chamadas >= 1, 'relógio consultado na tentativa');
});

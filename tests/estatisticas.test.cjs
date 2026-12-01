const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root] }));
const previousLoader = require.extensions['.ts'];
require.extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8');
  module._compile(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, filename);
};
const { somarEstatisticas, jogadoresParaRecalcular, parseJogadores, turmaAtiva, MAX_JOGADORES_RECALCULO, campoDaTemporada, MESES_POR_TEMPORADA } = require(path.join(root, 'api/_lib/estatisticas.ts'));
const { parseGestaoBody } = require(path.join(root, 'api/_lib/turmaGestao.ts'));
if (previousLoader) require.extensions['.ts'] = previousLoader;
else delete require.extensions['.ts'];

// 15/10/2026: 5ª temporada (Set–Out) de 2026.
const AGORA = new Date('2026-10-15T12:00:00Z');
// Números no gol (partidas com goleiro) vêm sempre, zerados quando não há.
const GK0 = { jogosComoGoleiro: 0, golsSofridosComoGoleiro: 0, jogosSemSofrerGol: 0, defesasComoGoleiro: 0 };
const TEMPORADA_ZERO = { chave: 't2026_5', gols: 0, assistencias: 0, jogos: 0, ...GK0 };

test('soma todas as turmas aprovadas e conta as ativas', () => {
  const turmas = [{ status: 'ativa' }, { status: 'encerrada' }, { ativo: false }, {}, { status: 'ativa' }];
  const participantes = [
    { status: 'aprovado', gols: 3, assistencias: 1, jogos: 5, vitorias: 2 },
    { status: 'aprovado', gols: 2, assistencias: 2, jogos: 4, vitorias: 1 },
    { status: 'aprovado', gols: 1, jogos: 1 },
    { status: 'pendente', gols: 9, jogos: 9 }, // pedido pendente não conta
    null, // documento não existe
  ];
  assert.deepEqual(somarEstatisticas(turmas, participantes, AGORA), {
    gols: 6, assistencias: 3, jogos: 10, vitorias: 3, ...GK0, turmas: 3, turmasAtivas: 1, temporada: TEMPORADA_ZERO,
  });
});

test('soma só a temporada atual', () => {
  const participantes = [
    { status: 'aprovado', gols: 10, jogos: 20, temporadas: { t2026_5: { gols: 2, assistencias: 1, jogos: 3 }, t2026_4: { gols: 8, jogos: 17 } } },
    { status: 'aprovado', gols: 4, jogos: 4, temporadas: { t2026_5: { gols: 1, jogos: 2, assistencias: -1 } } }, // negativo conta 0
    { status: 'pendente', temporadas: { t2026_5: { gols: 9, jogos: 9 } } },
  ];
  assert.deepEqual(somarEstatisticas([{}, {}, {}], participantes, AGORA).temporada, {
    chave: 't2026_5', gols: 3, assistencias: 1, jogos: 5, ...GK0,
  });
});

test('chave da temporada no fuso de Brasília', () => {
  assert.equal(campoDaTemporada(new Date('2026-01-01T12:00:00Z')), 't2026_1');
  assert.equal(campoDaTemporada(new Date('2026-12-31T12:00:00Z')), 't2026_6');
  // 1º/11 às 01h UTC ainda é 31/10 em Brasília: continua na temporada Set–Out.
  assert.equal(campoDaTemporada(new Date('2026-11-01T01:00:00Z')), 't2026_5');
  assert.equal(MESES_POR_TEMPORADA, 2);
});

test('dados estranhos não estragam a soma', () => {
  const total = somarEstatisticas([{}], [{ status: 'aprovado', gols: -4, assistencias: 'x', jogos: 2.7, vitorias: NaN, temporadas: 'x' }], AGORA);
  assert.deepEqual(total, { gols: 0, assistencias: 0, jogos: 2, vitorias: 0, ...GK0, turmas: 1, turmasAtivas: 1, temporada: TEMPORADA_ZERO });
  assert.deepEqual(somarEstatisticas([], [], AGORA), { gols: 0, assistencias: 0, jogos: 0, vitorias: 0, ...GK0, turmas: 0, turmasAtivas: 0, temporada: TEMPORADA_ZERO });
  assert.equal(turmaAtiva({ status: 'encerrada' }), false);
  assert.equal(turmaAtiva({ ativo: false }), false);
  assert.equal(turmaAtiva({}), true);
});

test('recálculo da partida: só o organizador e só membros da turma', () => {
  const turma = { creatorId: 'dono', participantes: ['dono', 'ana', 'beto'] };
  assert.deepEqual(jogadoresParaRecalcular('dono', turma, ['ana', 'ana', 'estranho', 'beto']), { ok: true, jogadores: ['ana', 'beto'] });
  assert.equal(jogadoresParaRecalcular('ana', turma, ['ana']).code, 'nao_organizador');
  assert.equal(jogadoresParaRecalcular('dono', null, ['ana']).status, 404);
});

test('recálculo da partida: organizador temporário só no prazo de 24 h e ainda membro', () => {
  const H = 3600_000;
  const agora = Date.UTC(2026, 10, 5, 12);
  const ts = (ms) => ({ toMillis: () => ms });
  const turma = (extra = {}) => ({
    creatorId: 'dono', participantes: ['dono', 'ana', 'beto'],
    organizadorTemporario: { uid: 'ana', nome: 'Ana', desde: ts(agora - 2 * H) }, ...extra,
  });
  assert.deepEqual(jogadoresParaRecalcular('ana', turma(), ['beto', 'zeca'], agora), { ok: true, jogadores: ['beto'] });
  assert.equal(jogadoresParaRecalcular('beto', turma(), ['beto'], agora).code, 'nao_organizador');
  const vencido = turma({ organizadorTemporario: { uid: 'ana', nome: 'Ana', desde: ts(agora - 25 * H) } });
  assert.equal(jogadoresParaRecalcular('ana', vencido, ['beto'], agora).code, 'nao_organizador');
  assert.equal(jogadoresParaRecalcular('ana', turma({ participantes: ['dono', 'beto'] }), ['beto'], agora).code, 'nao_organizador');
  assert.equal(jogadoresParaRecalcular('ana', turma({ encerradaPor: 'moderacao' }), ['beto'], agora).code, 'nao_organizador');
  assert.equal(jogadoresParaRecalcular('ana', turma({ organizadorTemporario: null }), ['beto'], agora).code, 'nao_organizador');
  assert.equal(jogadoresParaRecalcular('ana', turma({ organizadorTemporario: { uid: 'ana', desde: 'ontem' } }), ['beto'], agora).code, 'nao_organizador');
});

test('valida a lista de jogadores e as novas ações', () => {
  assert.deepEqual(parseJogadores(['a', 'b', 'a']), ['a', 'b']);
  assert.equal(parseJogadores([]), null);
  assert.equal(parseJogadores('a'), null);
  assert.equal(parseJogadores(['../x']), null);
  assert.equal(parseJogadores(Array.from({ length: MAX_JOGADORES_RECALCULO + 1 }, (_, i) => `u${i}`)), null);

  assert.deepEqual(parseGestaoBody({ action: 'estatisticas-proprias', uid: 'outro' }), { ok: true, value: { action: 'estatisticas-proprias' } });
  assert.deepEqual(parseGestaoBody({ action: 'estatisticas', turmaId: 't1', jogadores: ['ana'] }).value, { action: 'estatisticas', turmaId: 't1', jogadores: ['ana'] });
  assert.equal(parseGestaoBody({ action: 'estatisticas', turmaId: 't1' }).ok, false);
  assert.deepEqual({ ...parseGestaoBody({ action: 'resumo', turmaId: 't1' }).value }, { action: 'resumo', turmaId: 't1' });
  assert.equal(parseGestaoBody({ action: 'resumo', turmaId: 'a/b' }).ok, false);
  assert.equal(parseGestaoBody({ action: 'estatisticas', jogadores: ['ana'] }).ok, false);
});

test('recálculo: temporário que saiu e foi aprovado de novo depois da escolha não recupera o papel', () => {
  const H = 3600_000;
  const agora = Date.UTC(2026, 10, 5, 12);
  const ts = (ms) => ({ toMillis: () => ms });
  const turma = { creatorId: 'dono', participantes: ['dono', 'ana', 'beto'], organizadorTemporario: { uid: 'ana', nome: 'Ana', desde: ts(agora - 5 * H) } };
  assert.equal(jogadoresParaRecalcular('ana', turma, ['beto'], agora, { aprovadoEm: ts(agora - 30 * H) }).ok, true);
  assert.equal(jogadoresParaRecalcular('ana', turma, ['beto'], agora, {}).ok, true, 'membro antigo sem aprovadoEm');
  assert.equal(jogadoresParaRecalcular('ana', turma, ['beto'], agora, { aprovadoEm: ts(agora - H) }).code, 'nao_organizador');
});

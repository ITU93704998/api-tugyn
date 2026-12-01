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
const M = require(path.join(root, 'api/_lib/mercadoBola.ts'));
const A = require(path.join(root, 'api/_lib/amistosos.ts'));
if (previousLoader) require.extensions['.ts'] = previousLoader;
else delete require.extensions['.ts'];

const PALMAS = { city: 'Palmas', state: 'TO', cityId: 'to-palmas' };
const GURUPI = { city: 'Gurupi', state: 'TO', cityId: 'to-gurupi' };
const U = (n) => `${n}`.padEnd(12, 'x');

/** Firestore de mentira: coleções por caminho ("times/x", "users/x", "users/x/restrito/perfil", "mercado/x"). */
function bancoFalso(docs) {
  const gravados = [];
  const pegar = (obj, campo) => campo.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  const snap = (p) => ({ id: p.split('/').pop(), exists: Boolean(docs[p]), data: () => (docs[p] ? { ...docs[p] } : undefined), get: (c) => docs[p]?.[c] });
  const consulta = (colecao, filtros = [], depois = '', limite = 1000) => ({
    where: (c, op, v) => consulta(colecao, [...filtros, [c, v]], depois, limite),
    orderBy: () => consulta(colecao, filtros, depois, limite),
    startAfter: (id) => consulta(colecao, filtros, id, limite),
    limit: (n) => consulta(colecao, filtros, depois, n),
    get: async () => ({
      docs: Object.keys(docs)
        .filter((p) => p.startsWith(`${colecao}/`) && p.split('/').length === 2)
        .map((p) => [p.split('/')[1], docs[p]])
        .filter(([id, d]) => filtros.every(([c, v]) => pegar(d, c) === v) && (!depois || id > depois))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(0, limite)
        .map(([id, d]) => ({ id, data: () => ({ ...d }) })),
    }),
  });
  return {
    gravados,
    collection: (c) => consulta(c),
    doc: (p) => ({ path: p, get: async () => snap(p), set: async (d) => { gravados.push([p, d]); docs[p] = d; }, update: async (d) => { gravados.push([p, d]); Object.assign(docs[p], d); } }),
    getAll: async (...refs) => refs.map((r) => snap(r.path)),
  };
}

const jogador = (uid, { cidade = PALMAS, sports = { futebol: { positions: ['Goleiro'] } }, mercado = {}, perfil = {}, avaliacao } = {}) => ({
  [`users/${uid}`]: { name: `Nome ${uid}`, userName: uid.slice(0, 4), profileImage: '', location: cidade, estatisticas: { jogos: 3, gols: 2 }, ...perfil },
  [`users/${uid}/restrito/perfil`]: { sports, ...(avaliacao ? { avaliacao } : {}) },
  [`mercado/${uid}`]: { ativo: true, cobraJogo: null, cobraCampeonato: null, dias: [], cidade, esportes: Object.keys(sports), ...mercado },
});

test('pedidos: valida valores, dias, filtros e página; roteado pela rota de amistosos', () => {
  assert.ok(A.ehAcaoDeAmistoso({ action: 'mercado_listar' }));
  assert.deepEqual(A.parseAmistosoBody({ action: 'mercado_perfil', ativo: true, cobraJogo: 40, dias: [5, 3, 3] }).value, { action: 'mercado_perfil', ativo: true, cobraJogo: 40, cobraCampeonato: null, dias: [3, 5] });
  assert.equal(A.parseAmistosoBody({ action: 'mercado_perfil', ativo: true, cobraJogo: 0 }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_perfil', ativo: true, cobraJogo: 10.5 }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_perfil', ativo: true, cobraCampeonato: 10000 }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_perfil', ativo: 'sim' }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_perfil', ativo: true, dias: [7] }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_listar', timeId: 'eu_1', valor: 'caro' }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_listar', timeId: 'eu' }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_listar', timeId: 'eu_1', cursor: '../x' }).ok, false);
  assert.equal(A.parseAmistosoBody({ action: 'mercado_listar', timeId: 'eu_1', busca: ' JOÃO ' }).value.busca, 'joao');
});

test('nota: só a partir de 3 avaliações, média dos critérios', () => {
  assert.equal(M.notaDoResumo({ total: 2, convivencia: 10, comprometimento: 10, fairPlay: 10 }), null);
  assert.equal(M.notaDoResumo({ total: 3, convivencia: 15, comprometimento: 12, fairPlay: 12 }), 4.3);
  assert.equal(M.notaDoResumo(undefined), null);
});

test('esportes: campo e society viram futebol; perfil só com futebol/futsal (ids antigos aceitos)', () => {
  assert.deepEqual(M.esportesDoTime({ modalidade: 'society', modalidades: ['society', 'campo', 'futsal'] }).sort(), ['futebol', 'futsal']);
  assert.deepEqual(M.esportesDoPerfil({ volei: { positions: ['Líbero'] }, futsal: { positions: ['Ala', 'Pivô'] } }), { futsal: ['Ala', 'Pivô'] });
});

test('salvar: liga só com perfil público, cidade e modalidade; grava cidade e esportes copiados', async () => {
  const uid = U('ana');
  const banco = bancoFalso({ [`users/${uid}`]: { name: 'Ana', isPublic: false, location: PALMAS }, [`users/${uid}/restrito/perfil`]: { sports: { futsal: {} } } });
  const r1 = await M.definirMercado(banco, uid, { action: 'mercado_perfil', ativo: true, cobraJogo: 30, cobraCampeonato: null, dias: [1] });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'perfil-privado');
  // Desligar sempre pode (guarda as preferências).
  assert.ok((await M.definirMercado(banco, uid, { action: 'mercado_perfil', ativo: false, cobraJogo: 30, cobraCampeonato: null, dias: [1] })).ok);

  const ok = bancoFalso({ [`users/${uid}`]: { name: 'Ana', location: PALMAS }, [`users/${uid}/restrito/perfil`]: { sports: { futsal: { positions: ['Ala'] }, volei: {} } } });
  const r2 = await M.definirMercado(ok, uid, { action: 'mercado_perfil', ativo: true, cobraJogo: 30, cobraCampeonato: 250, dias: [1, 3] });
  assert.ok(r2.ok);
  const [caminho, dados] = ok.gravados[0];
  assert.equal(caminho, `mercado/${uid}`);
  assert.deepEqual(dados.cidade, PALMAS);
  assert.deepEqual(dados.esportes, ['futsal']);
  assert.equal(dados.cobraCampeonato, 250);

  const semCidade = bancoFalso({ [`users/${uid}`]: { name: 'Ana' }, [`users/${uid}/restrito/perfil`]: { sports: { futsal: {} } } });
  assert.equal((await M.definirMercado(semCidade, uid, { action: 'mercado_perfil', ativo: true, cobraJogo: null, cobraCampeonato: null, dias: [] })).code, 'sem-cidade');
});

test('listar: só o dono; só a cidade do time, a modalidade dele e perfis visíveis; sem o elenco', async () => {
  const dono = U('dono');
  const docs = {
    'times/t_1': { donoId: dono, membros: [dono, U('membro')], modalidade: 'futsal', cidade: PALMAS },
    ...jogador(U('ana'), { sports: { futsal: { positions: ['Ala Esquerda'] } }, mercado: { cobraJogo: 40 }, avaliacao: { total: 3, convivencia: 15, comprometimento: 15, fairPlay: 15 }, perfil: { mostrarIdade: true, idade: 25 } }),
    ...jogador(U('bia'), { sports: { futebol: { positions: ['Goleiro'] } } }), // modalidade que o time não joga
    ...jogador(U('cai'), { sports: { futsal: { positions: ['Pivô'] } }, perfil: { isPublic: false } }), // privado
    ...jogador(U('dia'), { sports: { futsal: { positions: ['Fixo'] } }, mercado: { ativo: false } }), // desligado
    ...jogador(U('eli'), { sports: { futsal: { positions: ['Pivô'] } }, perfil: { location: GURUPI } }), // mudou de cidade
    ...jogador(U('membro'), { sports: { futsal: { positions: ['Ala'] } } }), // já é do time
    ...jogador(U('fab'), { sports: { futsal: { positions: ['Goleiro'] } }, mercado: { cobraCampeonato: 300 } }),
  };
  const db = bancoFalso(docs);
  const pedido = { action: 'mercado_listar', timeId: 't_1', posicao: '', valor: '', busca: '', limite: 20, cursor: '' };
  const negado = await M.listarMercado(db, U('membro'), pedido);
  assert.equal(negado.ok, false);
  assert.equal(negado.code, 'nao-dono');

  const r = await M.listarMercado(db, dono, pedido);
  assert.ok(r.ok);
  assert.deepEqual(r.body.jogadores.map((j) => j.uid), [U('ana'), U('fab')]);
  const ana = r.body.jogadores[0];
  assert.equal(ana.nota, 5);
  assert.equal(ana.idade, 25);
  assert.equal(ana.cobraJogo, 40);
  assert.deepEqual(ana.posicoes, ['Ala Esquerda']);
  assert.equal(r.body.jogadores[1].idade, null);
  assert.equal(r.body.proximoCursor, null);

  assert.deepEqual((await M.listarMercado(db, dono, { ...pedido, posicao: 'Ala' })).body.jogadores.map((j) => j.uid), [U('ana')]);
  assert.deepEqual((await M.listarMercado(db, dono, { ...pedido, valor: 'campeonato' })).body.jogadores.map((j) => j.uid), [U('fab')]);
  assert.deepEqual((await M.listarMercado(db, dono, { ...pedido, valor: 'gratis' })).body.jogadores.map((j) => j.uid), []);
  assert.deepEqual((await M.listarMercado(db, dono, { ...pedido, busca: 'nome fab' })).body.jogadores.map((j) => j.uid), [U('fab')]);
});

test('sincronizar: recopia cidade e esportes; sem registro não grava', async () => {
  const uid = U('ana');
  const db = bancoFalso({ ...jogador(uid), [`users/${uid}`]: { name: 'Ana', location: GURUPI } });
  assert.ok((await M.sincronizarMercado(db, uid)).ok);
  assert.deepEqual(db.gravados[0][1].cidade, GURUPI);
  const vazio = bancoFalso({ [`users/${uid}`]: { name: 'Ana', location: GURUPI } });
  assert.equal((await M.sincronizarMercado(vazio, uid)).body.atualizado, false);
  assert.equal(vazio.gravados.length, 0);
});

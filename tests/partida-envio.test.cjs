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
  vm.runInNewContext(source, { exports: module.exports, module, require: name => { if (!(name in dependencies)) throw Error(name); return dependencies[name]; }, Date, Intl, JSON, console: { log() {}, error() {}, warn() {} }, process });
  return module.exports;
}

const HORA = 3_600_000;
const AGORA = Date.parse('2026-11-05T22:00:00Z'); // 19h em Brasília
const ts_ = ms => ({ toMillis: () => ms });
const SERVER = { servidor: true };
const inc = n => ({ incremento: n });
const clonar = v => (Array.isArray(v) ? v.map(clonar) : v && typeof v === "object" && typeof v.toMillis !== "function" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonar(x)])) : v);

const validation = { isSafeUid: v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) };
const estatisticas = load('estatisticas.ts', { './validation': validation });
const firestore = { FieldValue: { serverTimestamp: () => SERVER, increment: inc }, Timestamp: { fromMillis: ms => ts_(ms) } };
const financeiroRecebimentos = load('financeiroRecebimentos.ts', { './validation': validation });
// Interruptores do painel (novidades): ligados por padrão nos testes; cada teste pode desligar.
const NOVIDADES = { financeiro: true, 'financeiro-partida': true };
const novidadesServidor = { novidadeLigadaNoServidor: async (_db, ...ids) => ids.every((id) => NOVIDADES[id] === true) };
const mod = load('partidaEnvio.ts', { 'firebase-admin/firestore': firestore, './estatisticas': estatisticas, './validation': validation, './financeiroRecebimentos': financeiroRecebimentos, './novidadesServidor': novidadesServidor });

/** Firestore em memória com transação (tx.get/set/update), incrementos e campos com ponto. */
function fakeDb(initial) {
  const docs = new Map(Object.entries(initial).map(([k, v]) => [k, clonar(v)]));
  const valor = v => (v === SERVER ? ts_(AGORA) : v);
  const setCampo = (obj, caminho, v) => {
    const partes = caminho.split('.');
    let o = obj;
    for (const p of partes.slice(0, -1)) o = o[p] = typeof o[p] === 'object' && o[p] !== null ? o[p] : {};
    const ultimo = partes[partes.length - 1];
    o[ultimo] = v && typeof v === 'object' && 'incremento' in v ? (typeof o[ultimo] === 'number' ? o[ultimo] : 0) + v.incremento : valor(v);
  };
  const ref = key => ({ key });
  const snap = key => { const d = docs.get(key); return { exists: !!d, data: () => (d ? clonar(d) : undefined), get: c => c.split('.').reduce((o, k) => o?.[k], d) }; };
  const escritas = [];
  const db = {
    doc: ref,
    runTransaction: async fn => {
      const ops = [];
      const tx = {
        get: async r => snap(r.key),
        set: (r, data, opts) => ops.push(['set', r.key, data, opts]),
        update: (r, data) => ops.push(['update', r.key, data]),
      };
      const out = await fn(tx);
      for (const [op, key, data, opts] of ops) {
        escritas.push([op, key]);
        if (op === 'update' && !docs.has(key)) throw Error('not found ' + key);
        const base = op === 'set' && !opts?.merge ? {} : docs.get(key) ?? {};
        for (const [k, v] of Object.entries(data)) {
          if (op === 'set' && typeof v === 'object' && v !== null && !('incremento' in v) && v !== SERVER && !v.toMillis && !Array.isArray(v)) {
            base[k] = { ...(base[k] ?? {}), ...Object.fromEntries(Object.entries(v).map(([a, b]) => [a, valor(b)])) };
          } else setCampo(base, k, v);
        }
        docs.set(key, base);
      }
      return out;
    },
  };
  return { db, docs, escritas };
}

const T = 'turmas/t1';
const base = (extra = {}) => ({
  [T]: { creatorId: 'org', participantes: ['org', 'ana', 'bia', 'temp'], status: 'ativa', ...extra.turma },
  [`${T}/participantes/ana`]: { status: 'aprovado', gols: 1, jogos: 1, assistencias: 0 },
  [`${T}/participantes/bia`]: { status: 'aprovado', gols: 0, jogos: 0, assistencias: 0 },
  [`${T}/participantes/temp`]: { status: 'aprovado', gols: 0, jogos: 0, assistencias: 0, aprovadoEm: ts_(AGORA - 48 * HORA) },
  [`${T}/participantes/pend`]: { status: 'pendente' },
  [`${T}/resumo/atual`]: { membros: { ana: { nome: 'Ana', gols: 1, jogos: 1, assistencias: 0 }, bia: { nome: 'Bia', gols: 0, jogos: 0, assistencias: 0 } } },
  ...extra.docs,
});
const corpo = (jogadores, extra = {}) => ({ turmaId: 't1', partidaId: 'p1', partida: { nome: 'Quinta', data: new Date(AGORA - HORA).toISOString(), modalidade: 'futsal', ...extra }, jogadores });
const parse = b => { const r = mod.parsePartidaEnviada(b); assert.equal(r.ok, true, r.error); return r.value; };
const enviar = (db, uid, b, agora = AGORA) => mod.enviarPartida(db, uid, parse(b), agora);
const ANA1 = [{ participanteId: 'ana', nomeJogador: 'Ana', gols_partida: 1, assistencias: 0 }];

test('1º envio: partida com totais da lista, números, resumo, pendência e atividade', async () => {
  const { db, docs } = fakeDb(base());
  const r = await enviar(db, 'org', corpo([...ANA1, { participanteId: 'bia', nomeJogador: 'Bia', assistencias: 1 }, { nomeJogador: 'Convidado', gols_partida: 3 }]));
  assert.equal(r.ok, true);
  assert.deepEqual([...r.participantesAlterados].sort(), ['ana', 'bia']);
  const p = docs.get(`${T}/partidas/p1`);
  assert.equal(p.totalGols, 1);
  assert.equal(p.totalAssistencias, 1);
  assert.equal(p.totalJogadores, 2);
  assert.equal(p.modalidade, 'futsal');
  assert.equal(p.diaDoJogo, '2026-11-05');
  assert.equal(p.temporada, 't2026_6');
  assert.equal(p.enviadaPor, 'org');
  const ana = docs.get(`${T}/participantes/ana`);
  assert.equal(ana.gols, 2);
  assert.equal(ana.jogos, 2);
  assert.equal(ana.temporadas.t2026_6.gols, 1);
  assert.equal(docs.get(`${T}/resumo/atual`).membros.ana.gols, 2);
  assert.ok(docs.get('recalculosPendentes/t1').pendentes.bia);
  assert.ok(docs.get(T).ultimaAtividade);
});

test('LIB-01: reenviar o mesmo conteúdo não soma de novo (nem escreve)', async () => {
  const { db, docs, escritas } = fakeDb(base());
  await enviar(db, 'org', corpo(ANA1));
  const n = escritas.length;
  for (let i = 0; i < 3; i++) {
    const r = await enviar(db, 'org', corpo(ANA1));
    assert.equal(r.alterado, false);
  }
  assert.equal(escritas.length, n);
  assert.equal(docs.get(`${T}/participantes/ana`).gols, 2);
  assert.equal(docs.get(`${T}/participantes/ana`).jogos, 2);
});

test('correção aplica só a diferença; tirar alguém da lista desconta', async () => {
  const { db, docs } = fakeDb(base());
  await enviar(db, 'org', corpo([...ANA1, { participanteId: 'bia', gols_partida: 2 }]));
  await enviar(db, 'org', { ...corpo([{ participanteId: 'ana', gols_partida: 3 }]), revisaoEsperada: 1 });
  assert.equal(docs.get(`${T}/participantes/ana`).gols, 4);
  assert.equal(docs.get(`${T}/participantes/ana`).jogos, 2);
  assert.equal(docs.get(`${T}/participantes/bia`).gols, 0);
  assert.equal(docs.get(`${T}/participantes/bia`).jogos, 0);
  assert.equal(docs.get(`${T}/partidas/p1`).totalGols, 3);
});

test('LIB-02: jogador que não é membro aprovado é recusado; números fora do limite também', async () => {
  const { db, docs } = fakeDb(base());
  const r = await enviar(db, 'org', corpo([...ANA1, { participanteId: 'pend', nomeJogador: 'Pedro', gols_partida: 1 }]));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'jogador_fora');
  const r2 = await enviar(db, 'org', corpo([{ participanteId: 'fantasma', gols_partida: 1 }]));
  assert.equal(r2.code, 'jogador_fora');
  assert.equal(docs.has(`${T}/partidas/p1`), false);
  for (const gols of [99999, -1, 1.5, '3']) {
    assert.equal(mod.parsePartidaEnviada(corpo([{ participanteId: 'ana', gols_partida: gols }])).ok, false);
  }
  // Repetido na lista: soma, mas não passa de 99 por jogador.
  assert.equal(mod.parsePartidaEnviada(corpo([{ participanteId: 'ana', gols_partida: 60 }, { participanteId: 'ana', gols_partida: 60 }])).ok, false);
  assert.equal(mod.parsePartidaEnviada({ ...corpo(ANA1), partidaId: '../x' }).ok, false);
});

test('versão gravada adulterada (lista com 99999) não vira desconto/soma absurdo', async () => {
  const { db, docs } = fakeDb(base({ docs: { [`${T}/partidas/p1`]: { jogadores: [{ participanteId: 'ana', gols_partida: 99999 }], corrigivelAte: ts_(AGORA + HORA), salvadoEm: ts_(AGORA - HORA), temporada: 't2026_6', diaDoJogo: '2026-11-05' } } }));
  await enviar(db, 'org', { ...corpo(ANA1), revisaoEsperada: 0 }); // gravada sem revisão (versão anterior) = revisão 0
  // Antes tratado como 0 gols (fora do formato) com 1 jogo: agora 1 gol → +1 gol, jogos igual.
  assert.equal(docs.get(`${T}/participantes/ana`).gols, 2);
  assert.equal(docs.get(`${T}/participantes/ana`).jogos, 1);
});

test('organizador temporário no prazo envia; vencido, reaprovado depois ou membro comum, não', async () => {
  const temp = desde => ({ turma: { organizadorTemporario: { uid: 'temp', nome: 'Temp', desde: ts_(desde) } } });
  const ok = fakeDb(base(temp(AGORA - 2 * HORA)));
  assert.equal((await enviar(ok.db, 'temp', corpo(ANA1))).ok, true);
  const vencido = fakeDb(base(temp(AGORA - 25 * HORA)));
  assert.equal((await enviar(vencido.db, 'temp', corpo(ANA1))).code, 'sem_permissao');
  const reaprovado = fakeDb(base({ ...temp(AGORA - 2 * HORA), docs: { [`${T}/participantes/temp`]: { status: 'aprovado', aprovadoEm: ts_(AGORA - HORA) } } }));
  assert.equal((await enviar(reaprovado.db, 'temp', corpo(ANA1))).code, 'sem_permissao');
  const comum = fakeDb(base());
  assert.equal((await enviar(comum.db, 'bia', corpo(ANA1))).code, 'sem_permissao');
  assert.equal(comum.docs.has(`${T}/partidas/p1`), false);
  const moderada = fakeDb(base({ turma: { ...temp(AGORA - HORA).turma, encerradaPor: 'moderacao' } }));
  assert.equal((await enviar(moderada.db, 'temp', corpo(ANA1))).code, 'sem_permissao');
});

test('prazo de correção encerrado e turma inexistente', async () => {
  const { db } = fakeDb(base({ docs: { [`${T}/partidas/p1`]: { jogadores: ANA1, corrigivelAte: ts_(AGORA - 1), salvadoEm: ts_(AGORA - 30 * HORA) } } }));
  const r = await enviar(db, 'org', { ...corpo([{ participanteId: 'ana', gols_partida: 2 }]), revisaoEsperada: 0 });
  assert.equal(r.code, 'prazo_encerrado');
  const vazio = fakeDb({});
  assert.equal((await enviar(vazio.db, 'org', corpo(ANA1))).code, 'turma_nao_encontrada');
});

test('modalidade e temporada gravadas não mudam na correção', async () => {
  const { db, docs } = fakeDb(base());
  await enviar(db, 'org', corpo(ANA1));
  const corr = await enviar(db, 'org', { ...corpo([{ participanteId: 'ana', gols_partida: 2 }], { modalidade: 'futebol' }), revisaoEsperada: 1 });
  assert.equal(corr.ok, true);
  assert.equal(docs.get(`${T}/partidas/p1`).modalidade, 'futsal');
  assert.equal(docs.get(`${T}/partidas/p1`).temporada, 't2026_6');
});

test('prazo igual ao do app: meio-dia do dia seguinte, no máximo 35 h do 1º envio', () => {
  const jogo = Date.parse('2026-11-05T22:00:00Z');
  assert.equal(mod.calcularCorrigivelAte(jogo, jogo), Date.parse('2026-11-06T15:00:00Z'));
  const tarde = Date.parse('2026-11-06T18:00:00Z');
  assert.equal(mod.calcularCorrigivelAte(jogo, tarde), tarde + 2 * HORA);
});

test('auditoria: turma encerrada pela moderação recusa envio do dono; encerrada pelo organizador só aceita correção', async () => {
  const mod1 = fakeDb(base({ turma: { status: 'encerrada', ativo: false, encerradaPor: 'moderacao' } }));
  const r1 = await enviar(mod1.db, 'org', corpo(ANA1));
  assert.equal(r1.ok, false); assert.equal(r1.code, 'turma_encerrada'); assert.equal(mod1.docs.has(`${T}/partidas/p1`), false);
  assert.equal(mod1.docs.get(`${T}/participantes/ana`).gols, 1);
  const vol = fakeDb(base({ turma: { status: 'encerrada', ativo: false } }));
  assert.equal((await enviar(vol.db, 'org', corpo(ANA1))).code, 'turma_encerrada', 'partida nova recusada');
  const comPartida = fakeDb(base());
  await enviar(comPartida.db, 'org', corpo(ANA1));
  comPartida.docs.get(T).status = 'encerrada'; comPartida.docs.get(T).ativo = false;
  const corr = await enviar(comPartida.db, 'org', { ...corpo([{ ...ANA1[0], gols_partida: 2 }]), revisaoEsperada: 1 });
  assert.equal(corr.ok, true, 'correção no prazo de partida já enviada continua possível');
});

test('auditoria: reenvio antigo não desfaz a correção mais nova (revisão); retry idêntico continua confirmado', async () => {
  const { db, docs } = fakeDb(base());
  const r1 = await enviar(db, 'org', { ...corpo(ANA1), revisaoEsperada: 0 });
  assert.equal(r1.revisao, 1);
  const r2 = await enviar(db, 'org', { ...corpo([{ ...ANA1[0], gols_partida: 5 }]), revisaoEsperada: 1 });
  assert.equal(r2.ok, true); assert.equal(r2.revisao, 2);
  const velho = await enviar(db, 'org', { ...corpo(ANA1), revisaoEsperada: 1 });
  assert.equal(velho.ok, false); assert.equal(velho.code, 'partida_desatualizada'); assert.equal(velho.status, 409);
  assert.equal(docs.get(`${T}/partidas/p1`).jogadores[0].gols_partida, 5);
  const retry = await enviar(db, 'org', { ...corpo([{ ...ANA1[0], gols_partida: 5 }]), revisaoEsperada: 1 });
  assert.equal(retry.ok, true, 'mesmo conteúdo já gravado: idempotente'); assert.equal(retry.revisao, 2);
  // Sem revisão (app antigo ou partida enviada por versão anterior): não muda partida já gravada; devolve a revisão atual.
  const antigo = await enviar(db, 'org', corpo([{ ...ANA1[0], gols_partida: 3 }]));
  assert.equal(antigo.ok, false); assert.equal(antigo.code, 'partida_desatualizada'); assert.equal(antigo.revisaoAtual, 2);
  assert.equal(docs.get(`${T}/partidas/p1`).jogadores[0].gols_partida, 5);
  // Retry idêntico sem revisão continua confirmado (resposta perdida de app antigo).
  assert.equal((await enviar(db, 'org', corpo([{ ...ANA1[0], gols_partida: 5 }]))).ok, true);
  // Substituição consciente: com a revisão atual devolvida no conflito.
  const subst = await enviar(db, 'org', { ...corpo([{ ...ANA1[0], gols_partida: 3 }]), revisaoEsperada: antigo.revisaoAtual });
  assert.equal(subst.ok, true); assert.equal(subst.revisao, 3);
});

test('revalidação AUD-04: revisão malformada é recusada; partida nova aceita sem revisão ou com 0, nunca com outra', async () => {
  for (const ruim of ['1', -1, 1.5, true, {}]) {
    const r = mod.parsePartidaEnviada({ ...corpo(ANA1), revisaoEsperada: ruim });
    assert.equal(r.ok, false); assert.equal(r.status, 400, 'revisão ' + JSON.stringify(ruim));
  }
  assert.equal((await enviar(fakeDb(base()).db, 'org', corpo(ANA1))).ok, true);
  assert.equal((await enviar(fakeDb(base()).db, 'org', { ...corpo(ANA1), revisaoEsperada: null })).ok, true);
  const outra = await enviar(fakeDb(base()).db, 'org', { ...corpo(ANA1), revisaoEsperada: 3 });
  assert.equal(outra.code, 'partida_desatualizada'); assert.equal(outra.revisaoAtual, 0);
});

test('faltas: "confirmou e não veio" é gravado, sem quem jogou, sem repetir e em ordem; não mexe em estatística', async () => {
  const { db, docs } = fakeDb(base());
  const r = await enviar(db, 'org', corpo(ANA1, { faltaram: ['bia', 'ana', 'bia', 'temp'] }));
  assert.equal(r.ok, true);
  assert.deepEqual([...docs.get(`${T}/partidas/p1`).faltaram], ['bia', 'temp']);
  assert.deepEqual([...r.participantesAlterados], ['ana']);
  assert.equal(docs.get(`${T}/participantes/bia`).jogos, 0);
});

test('faltas: mudar só as faltas é uma correção (com revisão); reenvio igual não escreve', async () => {
  const { db, docs, escritas } = fakeDb(base());
  await enviar(db, 'org', corpo(ANA1, { faltaram: ['bia'] }));
  const n = escritas.length;
  assert.equal((await enviar(db, 'org', { ...corpo(ANA1, { faltaram: ['bia'] }), revisaoEsperada: 1 })).alterado, false);
  assert.equal(escritas.length, n);
  const semRevisao = await enviar(db, 'org', corpo(ANA1, { faltaram: [] }));
  assert.equal(semRevisao.ok, false);
  assert.equal(semRevisao.code, 'partida_desatualizada');
  const r = await enviar(db, 'org', { ...corpo(ANA1, { faltaram: [] }), revisaoEsperada: 1 });
  assert.equal(r.alterado, true);
  assert.deepEqual([...docs.get(`${T}/partidas/p1`).faltaram], []);
});

test('faltas: app antigo (sem o campo) mantém as gravadas; lista malformada é recusada', async () => {
  const { db, docs } = fakeDb(base());
  await enviar(db, 'org', corpo(ANA1, { faltaram: ['bia'] }));
  const r = await enviar(db, 'org', corpo(ANA1));
  assert.equal(r.alterado, false);
  assert.deepEqual([...docs.get(`${T}/partidas/p1`).faltaram], ['bia']);
  for (const faltaram of ['bia', [7], ['a/b'], Array.from({ length: 101 }, (_, i) => 'u' + i)]) {
    const p = mod.parsePartidaEnviada(corpo(ANA1, { faltaram }));
    assert.equal(p.ok, false, JSON.stringify(faltaram).slice(0, 40));
  }
});

// ─── Financeiro da turma: recebimentos da partida ───────────────────────────
const REC = `${T}/recebimentosPartida/p1`;
const MENS = (id) => `${T}/mensalidades/${id}`;
const DIARIA_ANA = { participanteId: 'ana', nome: 'Ana', tipo: 'diaria', mes: null, valor: 2000, forma: 'pix' };
const CONVIDADO = { participanteId: null, nome: 'Zé', tipo: 'convidado', mes: null, valor: 2500, forma: 'dinheiro' };
const MENSAL_BIA = { participanteId: 'bia', nome: 'Bia', tipo: 'mensalidade', mes: '2026-11', valor: 9000, forma: 'pix' };
const comRec = (recebimentos, extra = {}) => ({ ...corpo(ANA1), recebimentos, ...extra });
const CONFIG_FIN = { ativo: true, mensalidade: 9000, vencimentoDia: 10, diaria: 2000, convidado: 2500, chavePix: "", recebedor: "", saldoInicial: 0, caixaAberto: false };
const baseFin = (extra = {}) => base({ ...extra, docs: { [`${T}/financeiro/config`]: CONFIG_FIN, [`${T}/financeiroMembros/bia`]: { tipo: "mensalista" }, ...extra.docs } });

test('financeiro: envio sem recebimentos não grava financeiro e mantém a assinatura antiga', async () => {
  const { db, docs, escritas } = fakeDb(baseFin());
  await enviar(db, 'org', corpo(ANA1));
  assert.equal(parse(corpo(ANA1)).recebimentos, null);
  assert.equal(escritas.some(([, k]) => k.includes('recebimentosPartida') || k.includes('mensalidades')), false);
  assert.equal('assinaturaRecebimentos' in docs.get(`${T}/partidas/p1`), false);
  // A assinatura da partida continua a mesma função de antes (sem nada do financeiro).
  const p = parse(corpo(ANA1));
  assert.equal(mod.assinatura({ nome: 'Quinta', jogadoresPorTime: p.jogadoresPorTime, metodoSorteio: p.metodoSorteio, gerado: p.gerado, jogadores: p.jogadores }),
    JSON.stringify(['Quinta', 0, '', false, [['ana', 'ana', 'Ana', false, 1, 0, 3, 0, 1, 0, 0, 0, 0]]]));
});

test('financeiro: primeiro envio com recebimentos grava o documento com o total certo', async () => {
  const { db, docs } = fakeDb(baseFin());
  const r = await enviar(db, 'org', comRec([DIARIA_ANA, CONVIDADO]));
  assert.equal(r.ok, true);
  const rec = docs.get(REC);
  assert.equal(rec.total, 4500);
  assert.equal(rec.itens.length, 2);
  assert.equal(rec.data, '2026-11-05');
  assert.equal(rec.revisao, 1);
});

test('financeiro: reenvio idêntico com recebimentos não escreve nada', async () => {
  const { db, escritas } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([DIARIA_ANA, CONVIDADO]));
  const n = escritas.length;
  const r = await enviar(db, 'org', comRec([CONVIDADO, DIARIA_ANA]));
  assert.equal(r.alterado, false);
  assert.equal(escritas.length, n);
});

test('financeiro: reenvio sem o convidado substitui itens e total, sem mexer nas estatísticas', async () => {
  const { db, docs } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([DIARIA_ANA, CONVIDADO]));
  const gols = docs.get(`${T}/participantes/ana`).gols;
  const r = await enviar(db, 'org', comRec([DIARIA_ANA], { revisaoEsperada: 1 }));
  assert.equal(r.alterado, true);
  assert.equal(docs.get(REC).total, 2000);
  assert.equal(docs.get(REC).itens.length, 1);
  assert.equal(docs.get(`${T}/participantes/ana`).gols, gols);
});

test('financeiro: mensalidade paga no dia cria o documento com origem partida', async () => {
  const { db, docs } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([MENSAL_BIA]));
  const m = docs.get(MENS('2026-11_bia'));
  assert.equal(m.pago, true);
  assert.equal(m.origem, 'partida');
  assert.equal(m.partidaId, 'p1');
  assert.equal(m.forma, 'pix');
  assert.equal(m.valor, 9000);
  assert.equal(m.participanteId, 'bia');
  assert.equal(m.mes, '2026-11');
});

test('financeiro: mensalidade já paga à mão não é sobrescrita', async () => {
  const manual = { participanteId: 'bia', mes: '2026-11', valor: 9000, pago: true, forma: 'dinheiro', pagoEm: ts_(AGORA - 10 * HORA), origem: 'manual', partidaId: null, marcadoPor: 'org' };
  const { db, docs } = fakeDb(baseFin({ docs: { [MENS('2026-11_bia')]: manual } }));
  await enviar(db, 'org', comRec([MENSAL_BIA]));
  const m = docs.get(MENS('2026-11_bia'));
  assert.equal(m.origem, 'manual');
  assert.equal(m.forma, 'dinheiro');
  assert.equal(m.pagoEm.toMillis(), AGORA - 10 * HORA);
});

test('financeiro: reenvio que tira a mensalidade desfaz só a de origem partida e mesmo partidaId', async () => {
  const { db, docs } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([MENSAL_BIA]));
  await enviar(db, 'org', comRec([], { revisaoEsperada: 1 }));
  const m = docs.get(MENS('2026-11_bia'));
  assert.equal(m.pago, false);
  assert.equal(m.forma, null);
  assert.equal(m.pagoEm, null);

  // Mensalidade marcada à mão depois (origem manual) não é desfeita por um reenvio.
  const outra = fakeDb(baseFin());
  await enviar(outra.db, 'org', comRec([MENSAL_BIA]));
  outra.docs.set(MENS('2026-11_bia'), { ...outra.docs.get(MENS('2026-11_bia')), origem: 'manual', partidaId: null });
  await enviar(outra.db, 'org', comRec([], { revisaoEsperada: 1 }));
  assert.equal(outra.docs.get(MENS('2026-11_bia')).pago, true);
});

test('financeiro: mensalista que virou avulso depois (sem item de mensalidade) não mexe nas mensalidades', async () => {
  const { db, escritas } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([DIARIA_ANA]));
  assert.equal(escritas.some(([, k]) => k.includes('/mensalidades/')), false);
});

test('financeiro: mensalidade de quem não é da turma é ignorada', async () => {
  const { db, docs } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([{ ...MENSAL_BIA, participanteId: 'fantasma', nome: 'X' }]));
  assert.equal(docs.has(MENS('2026-11_fantasma')), false);
});

test('financeiro: recebimentos inválidos são recusados com 400', () => {
  const r = mod.parsePartidaEnviada(comRec(Array.from({ length: 61 }, () => DIARIA_ANA)));
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  assert.equal(r.code, 'partida_invalida');
});

const MES_FIN = `${T}/financeiroMeses/2026-11`;

test('financeiro: turma sem financeiro (ou desligado) ignora os recebimentos', async () => {
  for (const docs of [{}, { [`${T}/financeiro/config`]: { ...CONFIG_FIN, ativo: false } }]) {
    const { db, docs: d } = fakeDb(base({ docs }));
    const r = await enviar(db, 'org', comRec([DIARIA_ANA]));
    assert.equal(r.ok, true);
    assert.equal(d.has(REC), false);
  }
});

test('financeiro: organizador temporário envia a partida, mas os recebimentos são ignorados', async () => {
  const { db, docs } = fakeDb(baseFin({ turma: { organizadorTemporario: { uid: 'temp', nome: 'Temp', desde: ts_(AGORA - HORA) } } }));
  const r = await enviar(db, 'temp', comRec([DIARIA_ANA, MENSAL_BIA]));
  assert.equal(r.ok, true);
  assert.equal(docs.has(REC), false);
  assert.equal(docs.has(MENS('2026-11_bia')), false);
});

test('financeiro: valores e mês vêm da turma e da partida, não do app', async () => {
  const { db, docs } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([{ ...DIARIA_ANA, valor: 99999 }, { ...MENSAL_BIA, mes: '2020-01', valor: 1 }]));
  assert.deepEqual(JSON.parse(JSON.stringify(docs.get(REC).itens.map((x) => [x.tipo, x.valor, x.mes]))), [['diaria', 2000, null], ['mensalidade', 9000, '2026-11']]);
  assert.equal(docs.get(REC).total, 11000);
  assert.equal(docs.get(MENS('2026-11_bia')).valor, 9000);
  assert.equal(docs.has(MENS('2020-01_bia')), false);
});

test('financeiro: mensalidade de quem não é mensalista vira diária e não marca mensalidade', async () => {
  const { db, docs } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([{ ...MENSAL_BIA, participanteId: 'ana', nome: 'Ana' }]));
  assert.equal(docs.get(REC).itens[0].tipo, 'diaria');
  assert.equal(docs.has(MENS('2026-11_ana')), false);
});

test('financeiro: total das partidas do mês (o que a turma vê com o caixa aberto) acompanha os reenvios', async () => {
  const { db, docs } = fakeDb(baseFin());
  await enviar(db, 'org', comRec([DIARIA_ANA, CONVIDADO]));
  assert.equal(docs.get(MES_FIN).partidas, 4500);
  await enviar(db, 'org', comRec([DIARIA_ANA], { revisaoEsperada: 1 }));
  assert.equal(docs.get(MES_FIN).partidas, 2000);
  assert.equal('itens' in docs.get(MES_FIN), false);
});

test('financeiro: interruptor "financeiro" ou "financeiro-partida" desligado no painel ignora os recebimentos (a partida vai normal)', async () => {
  for (const id of ['financeiro', 'financeiro-partida']) {
    NOVIDADES[id] = false;
    try {
      const { db, docs } = fakeDb(baseFin());
      const r = await enviar(db, 'org', comRec([DIARIA_ANA, MENSAL_BIA]));
      assert.equal(r.ok, true);
      assert.equal(docs.has(REC), false, id);
      assert.equal(docs.has(MENS('2026-11_bia')), false, id);
      assert.equal(docs.has(`${T}/partidas/p1`), true);
    } finally {
      NOVIDADES[id] = true;
    }
  }
});

test('financeiro: partida sem recebimentos nem consulta os interruptores', async () => {
  let consultou = false;
  const antes = novidadesServidor.novidadeLigadaNoServidor;
  novidadesServidor.novidadeLigadaNoServidor = async () => { consultou = true; return true; };
  try {
    const { db } = fakeDb(base());
    await enviar(db, 'org', corpo(ANA1));
    assert.equal(consultou, false);
  } finally {
    novidadesServidor.novidadeLigadaNoServidor = antes;
  }
});

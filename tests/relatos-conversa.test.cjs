// Relatos com resposta no app (Meus relatos): versão mínima, o que a pessoa vê, resposta do usuário e push.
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
const C = require(path.join(root, 'api/_lib/relatosConversa.ts'));
if (anterior) require.extensions['.ts'] = anterior;
else delete require.extensions['.ts'];

/** Firestore de mentira: vários documentos por caminho; transações serializadas (como o Firestore faz com conflitos). */
const aplicar = (dados, mudancas) => {
  for (const [k, v] of Object.entries(mudancas)) {
    const el = v && typeof v === 'object' ? (v.elements || v._elements) : null;
    if (Array.isArray(el)) dados[k] = [...(dados[k] || []), ...el];
    else if (v && typeof v === 'object' && v.constructor && /Transform|Sentinel|FieldValue/.test(v.constructor.name)) dados[k] = Date.now();
    else dados[k] = v;
  }
};
const banco = (relato, outros = {}) => {
  const docs = { 'relatos/r1': { ...relato }, ...outros };
  const snap = (p) => ({ exists: p in docs, get: (k) => docs[p]?.[k], data: () => docs[p] });
  let fila = Promise.resolve();
  return {
    docs,
    get dados() { return docs['relatos/r1']; },
    doc: (p) => ({ path: p, get: async () => snap(p) }),
    runTransaction: (fn) => {
      const vez = fila.then(() => fn({
        get: async (ref) => snap(ref.path),
        update: (ref, m) => aplicar(docs[ref.path], m),
        set: (ref, d) => { docs[ref.path] = { ...d }; },
      }));
      fila = vez.catch(() => {});
      return vez;
    },
  };
};

test('só o app 6.6 ou mais novo recebe resposta no app', () => {
  assert.equal(C.appSuportaResposta('6.6'), true);
  assert.equal(C.appSuportaResposta('6.10'), true);
  assert.equal(C.appSuportaResposta('7.0.1'), true);
  assert.equal(C.appSuportaResposta('6.5'), false);
  assert.equal(C.appSuportaResposta(''), false);
  assert.equal(C.appSuportaResposta('abc'), false);
});

test('a pessoa vê só texto, hora e se foi a equipe ou ela (nunca qual administrador nem a nota)', () => {
  const r = C.meuRelatoDe('r1', { uid: 'u', categoria: 'erro', texto: 'Não aprova', status: 'respondido', nota: 'bug interno', criadoEm: 5,
    respostas: [{ texto: 'Já corrigimos', em: 7, por: 'adm1', canal: 'email' }, { texto: 'Valeu', em: 9, por: '', canal: 'app', autor: 'usuario' }, 'lixo'] });
  assert.equal('nota' in r, false);
  assert.deepEqual(r.mensagens, [{ texto: 'Já corrigimos', em: 7, autor: 'equipe' }, { texto: 'Valeu', em: 9, autor: 'usuario' }]);
  assert.equal(JSON.stringify(r).includes('adm1'), false);
  assert.equal(C.meuRelatoDe('r2', { categoria: 'hack', status: 'apagado' }).categoria, 'outro');
});

test('mensagem do usuário: limpa controles, mantém quebras, de 2 a 2000', () => {
  assert.equal(C.parseMensagem('a'), null);
  assert.equal(C.parseMensagem(5), null);
  assert.equal(C.parseMensagem('x'.repeat(2001)), null);
  assert.equal(C.parseMensagem('  Ainda\r\nnão\u0007\n\n\n\nfoi  '), 'Ainda\nnão \n\nfoi');
});

test('responder: só o dono; entra como "usuario" pelo app e o relato volta a aberto', async () => {
  const db = banco({ uid: 'dono', categoria: 'erro', texto: 'x', status: 'respondido', respostas: [{ texto: 'Já corrigimos', em: 1, por: 'adm', canal: 'app', autor: 'equipe' }] });
  await assert.rejects(C.responderComoUsuario(db, 'outro', 'r1', 'Oi', 'msg_00000001'), (e) => e.status === 404);
  const { relato: r, nova } = await C.responderComoUsuario(db, 'dono', 'r1', 'Ainda não funciona', 'msg_00000001', 1000);
  assert.equal(nova, true);
  assert.equal(db.dados.status, 'aberto');
  assert.deepEqual(r.mensagens.at(-1), { texto: 'Ainda não funciona', em: 1000, autor: 'usuario' });
  assert.equal(JSON.stringify(r).includes('msg_00000001'), false, 'o id da mensagem não volta para a tela');
});

test('conversa longa demais é recusada; "resolver" só pelo dono', async () => {
  const db = banco({ uid: 'dono', status: 'aberto', respostas: Array.from({ length: C.MENSAGENS_MAX }, (_, i) => ({ texto: 't' + i, em: i })) });
  await assert.rejects(C.responderComoUsuario(db, 'dono', 'r1', 'mais uma', 'msg_00000009'), (e) => e.status === 409);
  await assert.rejects(C.marcarResolvidoPeloUsuario(db, 'intruso', 'r1'), (e) => e.status === 404);
  const r = await C.marcarResolvidoPeloUsuario(db, 'dono', 'r1');
  assert.equal(r.status, 'resolvido');
});

test('push da resposta: só para a pessoa, abre a conversa e nunca leva o texto', () => {
  const a = C.avisoRespostaDaEquipe('u1', 'r1', 3);
  assert.deepEqual(a.recipientUids, ['u1']);
  assert.equal(a.draft.data.tipo, 'relato_resposta');
  assert.equal(a.draft.data.relatoId, 'r1');
  assert.equal(a.dedupeKey, 'relato_resp_r1_3');
  assert.equal(a.draft.body, 'Toque para ler a resposta.');
  assert.equal(C.avisoRespostaDoUsuario('r1', 4, []), null);
  assert.equal(C.avisoRespostaDoUsuario('r1', 4, ['adm']).draft.data.tipo, 'aviso_geral');
});

test('falha do push não derruba a resposta', async () => {
  assert.equal(await C.avisarUsuario({}, 'u1', 'r1', 1, async () => { throw new Error('expo fora'); }), false);
  assert.equal(await C.avisarUsuario({}, 'u1', 'r1', 1, async () => ({ enviados: 1 })), true);
});

test('reenvio com o mesmo idMensagem não duplica nem gasta a cota de novo', async () => {
  const db = banco({ uid: 'dono', status: 'respondido', respostas: [{ texto: 'Já corrigimos', em: 1, autor: 'equipe' }] });
  const primeira = await C.responderComoUsuario(db, 'dono', 'r1', 'Ainda não', 'msg_repetida1', 10);
  assert.equal(primeira.nova, true);
  const segunda = await C.responderComoUsuario(db, 'dono', 'r1', 'Ainda não', 'msg_repetida1', 20);
  assert.equal(segunda.nova, false);
  assert.equal(db.dados.respostas.filter((r) => r.autor === 'usuario').length, 1);
  assert.equal(db.docs['relatosCota/dono'].n, 1);
  assert.equal(C.parseIdMensagem('curto'), null);
  assert.equal(C.parseIdMensagem('../../x/y/zzzzzz'), null);
  assert.equal(C.parseIdMensagem('k3j9_ab-12'), 'k3j9_ab-12');
});

test('duas tentativas SIMULTÂNEAS da mesma mensagem: uma gravação, um push e a cota contada uma vez', async () => {
  const db = banco({ uid: 'dono', status: 'respondido', respostas: [] });
  const [x, y] = await Promise.all([
    C.responderComoUsuario(db, 'dono', 'r1', 'Oi de novo', 'msg_simultan', 10),
    C.responderComoUsuario(db, 'dono', 'r1', 'Oi de novo', 'msg_simultan', 10),
  ]);
  assert.deepEqual([x.nova, y.nova].sort(), [false, true]);
  assert.equal(db.dados.respostas.length, 1);
  assert.equal(db.docs['relatosCota/dono'].n, 1);
});

test('cota: 20 mensagens a cada 24 h por conta; a janela reinicia depois; recusa não grava nada', async () => {
  const agora = 10 * C.JANELA_COTA_MS;
  const db = banco({ uid: 'dono', status: 'aberto', respostas: [] }, { 'relatosCota/dono': { uid: 'dono', inicio: agora - 1000, n: C.RESPOSTAS_USUARIO_POR_DIA } });
  await assert.rejects(C.responderComoUsuario(db, 'dono', 'r1', 'mais uma', 'msg_estourou', agora), (e) => e.status === 429);
  assert.equal(db.dados.respostas.length, 0);
  const depois = await C.responderComoUsuario(db, 'dono', 'r1', 'mais uma', 'msg_estourou', agora - 1000 + C.JANELA_COTA_MS);
  assert.equal(depois.nova, true);
  assert.deepEqual({ ...db.docs['relatosCota/dono'] }, { uid: 'dono', inicio: agora - 1000 + C.JANELA_COTA_MS, n: 1 });
  // Cota estranha (lixo ou no futuro) não trava a pessoa: recomeça a janela.
  const lixo = banco({ uid: 'dono', respostas: [] }, { 'relatosCota/dono': { inicio: 'x', n: 999 } });
  assert.equal((await C.responderComoUsuario(lixo, 'dono', 'r1', 'oi oi', 'msg_lixo0001', 5)).nova, true);
});

/** Coleção de mentira: `orderBy` ordena e corta no limite; `semIndice` faz a consulta ordenada falhar como no Firestore. */
const colecao = (docs, { semIndice = false } = {}) => {
  const pedidos = [];
  const consulta = (ordenada, lim) => ({
    orderBy: () => consulta(true, lim),
    limit: (n) => consulta(ordenada, n),
    get: async () => {
      pedidos.push({ ordenada, lim });
      if (ordenada && semIndice) throw Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index'), { code: 9 });
      const lista = ordenada ? [...docs].sort((a, b) => b.criadoEm - a.criadoEm) : docs;
      return { docs: lista.slice(0, lim).map((d) => ({ id: d.id, data: () => d })) };
    },
  });
  return { pedidos, db: { collection: () => ({ where: () => consulta(false, Infinity) }) } };
};

test('lista: os mais recentes vêm primeiro e nunca somem (ordem e limite no servidor), com aviso de que há mais', async () => {
  // Os documentos chegam na ordem "errada": o mais novo por último. Sem orderBy no servidor, ele ficaria de fora.
  const docs = Array.from({ length: C.MEUS_RELATOS_MAX + 5 }, (_, i) => ({ id: 'r' + i, uid: 'u', texto: 't', criadoEm: i }));
  const { db, pedidos } = colecao(docs);
  const r = await C.listarMeusRelatos(db, 'u');
  assert.equal(r.relatos.length, C.MEUS_RELATOS_MAX);
  assert.equal(r.relatos[0].id, 'r' + (C.MEUS_RELATOS_MAX + 4));
  assert.equal(r.maisAntigos, true);
  assert.deepEqual(pedidos, [{ ordenada: true, lim: C.MEUS_RELATOS_MAX + 1 }]);
  const poucos = await C.listarMeusRelatos(colecao(docs.slice(0, 3)).db, 'u');
  assert.equal(poucos.maisAntigos, false);
});

test('lista sem o índice publicado: lê mais e ordena aqui (não quebra a tela)', async () => {
  const docs = [{ id: 'velho', criadoEm: 1 }, { id: 'novo', criadoEm: 9 }];
  const { db, pedidos } = colecao(docs, { semIndice: true });
  const r = await C.listarMeusRelatos(db, 'u');
  assert.deepEqual(r.relatos.map((x) => x.id), ['novo', 'velho']);
  assert.equal(r.maisAntigos, false);
  assert.equal(pedidos.length, 2);
  // Bateu no teto da leitura sem índice: não dá para garantir os mais novos, então a tela avisa.
  const muitos = Array.from({ length: 250 }, (_, i) => ({ id: 'r' + i, criadoEm: i }));
  assert.equal((await C.listarMeusRelatos(colecao(muitos, { semIndice: true }).db, 'u')).maisAntigos, true);
});

test('janela da cota: início um pouco no futuro (retentativa, relógio de outro servidor) continua valendo; não zera a contagem', () => {
  const agora = 1_000_000_000;
  assert.equal(C.janelaDaCotaValida(agora + 5_000, 7, agora), true, 'outra tentativa gravou um instante depois');
  assert.equal(C.janelaDaCotaValida(agora + C.TOLERANCIA_RELOGIO_MS + 1, 7, agora), false, 'muito no futuro: dado estranho');
  assert.equal(C.janelaDaCotaValida(agora - C.JANELA_COTA_MS, 7, agora), false, 'passou 24 h');
  assert.equal(C.janelaDaCotaValida(agora - 1000, -1, agora), false);
  assert.equal(C.janelaDaCotaValida(NaN, 1, agora), false);
  // Tipos estritos e limites: nada de conversão nem contagem absurda.
  assert.equal(C.janelaDaCotaValida(String(agora - 1000), 3, agora), false, 'início em texto');
  assert.equal(C.janelaDaCotaValida(agora - 1000, '8', agora), false, 'contagem em texto');
  assert.equal(C.janelaDaCotaValida(agora - 1000, 2.5, agora), false, 'contagem quebrada');
  assert.equal(C.janelaDaCotaValida(agora - 1000, C.RESPOSTAS_USUARIO_POR_DIA + 1, agora), false, 'acima do limite');
  assert.equal(C.janelaDaCotaValida(agora - 1000, C.RESPOSTAS_USUARIO_POR_DIA, agora), true, 'no limite: vale (e bloqueia)');
  assert.equal(C.janelaDaCotaValida(agora - 1000, 0, agora), true);
});

test('cota corrompida (n = 999 com data válida, ou contagem em texto) não bloqueia: a janela recomeça', async () => {
  const agora = 50 * C.JANELA_COTA_MS;
  for (const cota of [{ uid: 'dono', inicio: agora - 1000, n: 999 }, { uid: 'dono', inicio: agora - 1000, n: '8' }, { uid: 'dono', inicio: String(agora), n: 3 }]) {
    const db = banco({ uid: 'dono', status: 'aberto', respostas: [] }, { 'relatosCota/dono': cota });
    const r = await C.responderComoUsuario(db, 'dono', 'r1', 'ainda preciso', 'msg_corromp1', agora);
    assert.equal(r.nova, true, JSON.stringify(cota));
    assert.deepEqual({ ...db.docs['relatosCota/dono'] }, { uid: 'dono', inicio: agora, n: 1 });
  }
});

// ─── Relatos aguardando o suporte (novidade "relatos-espera") ─────────────────
const eq = (texto, em = 1) => ({ texto, em, por: 'adm', canal: 'app', autor: 'equipe' });
const us = (texto, em = 1) => ({ texto, em, por: '', canal: 'app', autor: 'usuario', idMensagem: `msg_${String(em).padStart(8, '0')}` });

test('seguidas: sem resposta da equipe, a mensagem que abriu o relato conta; depois da equipe, zera', () => {
  assert.equal(C.MAX_SEGUIDAS_USUARIO, 3);
  assert.equal(C.mensagensSeguidasDoUsuario([]), 1);
  assert.equal(C.mensagensSeguidasDoUsuario([us('a', 2)]), 2);
  assert.equal(C.mensagensSeguidasDoUsuario([us('a', 2), eq('ok', 3)]), 0);
  assert.equal(C.mensagensSeguidasDoUsuario([us('a', 2), eq('ok', 3), us('b', 4)]), 1);
  assert.equal(C.mensagensSeguidasDoUsuario('lixo'), 1);
});

test('limite: com limitarSeguidas, a 4ª seguida é recusada sem gravar; sem a opção, segue como hoje', async () => {
  const db = banco({ uid: 'dono', categoria: 'erro', texto: 'abertura', status: 'aberto', respostas: [us('a', 2), us('b', 3)] });
  await assert.rejects(
    C.responderComoUsuario(db, 'dono', 'r1', 'e aí?', 'msg_00000009', 1000, { limitarSeguidas: true }),
    (e) => e.status === 429 && /Já recebemos suas mensagens/.test(e.message),
  );
  assert.equal(db.dados.respostas.length, 2);
  const { nova } = await C.responderComoUsuario(db, 'dono', 'r1', 'e aí?', 'msg_00000009', 1000);
  assert.equal(nova, true);
});

test('limite: depois da resposta da equipe, volta a poder mandar até 3', async () => {
  const db = banco({ uid: 'dono', categoria: 'erro', texto: 'abertura', status: 'respondido', respostas: [us('a', 2), us('b', 3), eq('ok', 4)] });
  for (let i = 0; i < 3; i++) await C.responderComoUsuario(db, 'dono', 'r1', `m${i}`, `msg_0000010${i}`, 1000 + i, { limitarSeguidas: true });
  await assert.rejects(C.responderComoUsuario(db, 'dono', 'r1', 'm3', 'msg_00000103', 2000, { limitarSeguidas: true }), (e) => e.status === 429);
});

test('aviso: primeiraDaSequencia só quando a mensagem anterior é da equipe (a abertura já avisou)', async () => {
  const db = banco({ uid: 'dono', categoria: 'erro', texto: 'abertura', status: 'respondido', respostas: [eq('ok', 2)] });
  const a = await C.responderComoUsuario(db, 'dono', 'r1', 'ainda não', 'msg_00000201', 1000, { limitarSeguidas: true });
  assert.equal(a.primeiraDaSequencia, true);
  const b = await C.responderComoUsuario(db, 'dono', 'r1', 'mais info', 'msg_00000202', 1001, { limitarSeguidas: true });
  assert.equal(b.primeiraDaSequencia, false);
  const novo = banco({ uid: 'dono', categoria: 'erro', texto: 'abertura', status: 'aberto', respostas: [] });
  assert.equal((await C.responderComoUsuario(novo, 'dono', 'r1', 'detalhe', 'msg_00000203', 1002)).primeiraDaSequencia, false);
});

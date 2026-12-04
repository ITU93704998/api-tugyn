// Integração com o EMULADOR do Firestore (transações, conflitos e retentativas reais): reenvio simultâneo e cota.
// Não roda no `npm test` comum. Rodar (projeto demo-, sem credenciais, nada real):
//   cd "<pasta>/teste-regras/firestore-rules"
//   npx firebase emulators:exec --only firestore --project demo-tugyn "node \"<pasta>/apiTugyn/tests/relatos-conversa.emulator.cjs\""
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Rode dentro de "firebase emulators:exec" (FIRESTORE_EMULATOR_HOST ausente).');
if (process.env.GCLOUD_PROJECT && !process.env.GCLOUD_PROJECT.startsWith('demo-')) throw new Error('Só com projeto demo-.');

const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root] }));
require.extensions['.ts'] = (module, filename) => {
  module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, filename);
};
const { initializeApp, deleteApp } = require(require.resolve('firebase-admin/app', { paths: [root] }));
const { getFirestore } = require(require.resolve('firebase-admin/firestore', { paths: [root] }));
const C = require(path.join(root, 'api/_lib/relatosConversa.ts'));

const app = initializeApp({ projectId: 'demo-tugyn' }, 'relatos-conversa-emulador');
const db = getFirestore(app);
after(() => deleteApp(app));

const novoRelato = async (id, uid) => {
  await db.doc(`relatos/${id}`).set({ uid, categoria: 'erro', texto: 'Não aprova', status: 'respondido', criadoEm: Date.now(), respostas: [{ texto: 'Já corrigimos', em: 1, por: 'adm', canal: 'app', autor: 'equipe' }] });
  await db.doc(`relatosCota/${uid}`).delete();
};

test('10 tentativas SIMULTÂNEAS da mesma mensagem: uma gravação, cota contada uma vez', async () => {
  await novoRelato('rSimultaneo', 'uSimultaneo');
  const resultados = await Promise.allSettled(Array.from({ length: 10 }, () =>
    C.responderComoUsuario(db, 'uSimultaneo', 'rSimultaneo', 'Ainda não deu certo', 'msg_simultanea1')));
  const ok = resultados.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const falhas = resultados.filter((r) => r.status === 'rejected');
  assert.equal(falhas.length, 0, `nenhuma deveria falhar: ${falhas.map((f) => f.reason?.message).join(' | ')}`);
  assert.equal(ok.filter((r) => r.nova).length, 1, 'exatamente uma é nova (só ela manda push)');
  const doc = (await db.doc('relatos/rSimultaneo').get()).data();
  assert.equal(doc.respostas.filter((m) => m.autor === 'usuario').length, 1);
  assert.equal((await db.doc('relatosCota/uSimultaneo').get()).get('n'), 1);
});

/** ABORTED (código 10): a transação desistiu depois das retentativas. Nada foi gravado; a API responde 503 e o app reenvia. */
const abortada = (e) => e?.code === 10 || /ABORTED/.test(String(e?.message));

test('25 mensagens DIFERENTES ao mesmo tempo (estresse): nunca passa de 20 e a cota bate EXATAMENTE com o gravado', async () => {
  await novoRelato('rCota', 'uCota');
  const ids = Array.from({ length: 25 }, (_, i) => `msg_cota_${String(i).padStart(4, '0')}`);
  const rodada = (lista) => Promise.allSettled(lista.map((id) => C.responderComoUsuario(db, 'uCota', 'rCota', `Mensagem ${id}`, id)));
  const primeira = await rodada(ids);
  const estranhas = primeira.filter((r) => r.status === 'rejected' && r.reason?.status !== 429 && !abortada(r.reason));
  assert.equal(estranhas.length, 0, estranhas.map((f) => f.reason?.message).join(' | '));
  const conferir = async () => {
    const doc = (await db.doc('relatos/rCota').get()).data();
    const doUsuario = doc.respostas.filter((m) => m.autor === 'usuario');
    const n = (await db.doc('relatosCota/uCota').get()).get('n');
    assert.ok(doUsuario.length <= C.RESPOSTAS_USUARIO_POR_DIA, 'nunca passa da cota');
    assert.equal(n, doUsuario.length, 'a cota conta exatamente o que foi gravado (abortadas não contam)');
    assert.equal(new Set(doUsuario.map((m) => m.idMensagem)).size, doUsuario.length, 'sem duplicata');
    return doUsuario.length;
  };
  const depoisDaPrimeira = await conferir();
  // O app reenvia as que falharam por conflito com o MESMO id (e as já gravadas por engano também): nada duplica.
  const aReenviar = ids.filter((_, i) => primeira[i].status === 'rejected' && abortada(primeira[i].reason));
  console.log(JSON.stringify({ gravadasNaPrimeira: depoisDaPrimeira, abortadas: aReenviar.length }));
  await rodada([...aReenviar, ids[0], ids[1]]);
  const total = await conferir();
  assert.equal(total, C.RESPOSTAS_USUARIO_POR_DIA, 'com os reenvios, chega exatamente ao limite');
});

test('uso realista: 3 mensagens diferentes quase juntas são todas gravadas', async () => {
  await novoRelato('rReal', 'uReal');
  const r = await Promise.allSettled(['msg_real_0001', 'msg_real_0002', 'msg_real_0003'].map((id) => C.responderComoUsuario(db, 'uReal', 'rReal', 'oi ' + id, id)));
  assert.equal(r.filter((x) => x.status === 'fulfilled' && x.value.nova).length, 3, r.map((x) => x.reason?.message).join(' | '));
  assert.equal((await db.doc('relatosCota/uReal').get()).get('n'), 3);
});

test('lista da conta: mais recentes primeiro, só os da própria conta', async () => {
  const uid = 'uLista';
  const lote = db.batch();
  for (let i = 0; i < 35; i++) lote.set(db.doc(`relatos/lista${i}`), { uid, categoria: 'duvida', texto: 't' + i, status: 'aberto', criadoEm: 1000 + i, respostas: [] });
  lote.set(db.doc('relatos/deOutro'), { uid: 'outro', categoria: 'erro', texto: 'x', status: 'aberto', criadoEm: 99999, respostas: [] });
  await lote.commit();
  const r = await C.listarMeusRelatos(db, uid);
  assert.equal(r.relatos.length, C.MEUS_RELATOS_MAX);
  assert.equal(r.relatos[0].id, 'lista34');
  assert.equal(r.maisAntigos, true);
  assert.ok(r.relatos.every((x) => x.id !== 'deOutro'));
});

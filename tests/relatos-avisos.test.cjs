// Avisos de relato para os administradores (painel › Relatos do app › Como sou avisado) e resposta registrada.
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
const R = require(path.join(root, 'api/_lib/relatosAvisos.ts'));
const S = require(path.join(root, 'api/_lib/adminSuporte.ts'));
if (anterior) require.extensions['.ts'] = anterior;
else delete require.extensions['.ts'];

/** Firestore de mentira: só o que os avisos usam. */
const bancoCom = (prefs, abertos = 0) => ({
  collection: (nome) => ({
    where: (campo, _op, valor) => ({
      limit: () => ({ get: async () => ({ docs: Object.entries(prefs).filter(([, p]) => p[campo] === valor).map(([id]) => ({ id })) }) }),
      count: () => ({ get: async () => ({ data: () => ({ count: nome === 'relatos' ? abertos : 0 }) }) }),
    }),
  }),
});
const authCom = (admins) => ({ getUser: async (uid) => { if (!(uid in admins)) throw new Error('não existe'); return { customClaims: { admin: admins[uid] } }; } });

test('preferências: só aceita os dois campos booleanos', () => {
  assert.deepEqual(R.parsePreferencias({ relatoNovo: true, resumoDiario: false, extra: 1 }), { relatoNovo: true, resumoDiario: false });
  assert.equal(R.parsePreferencias({ relatoNovo: 'sim', resumoDiario: false }), null);
  assert.equal(R.parsePreferencias(null), null);
});

test('relato novo: avisa só quem ligou e continua administrador, sem o texto do relato', async () => {
  const db = bancoCom({ adm1: { relatoNovo: true }, adm2: { relatoNovo: true }, ex: { relatoNovo: true }, adm3: { relatoNovo: false } });
  const auth = authCom({ adm1: true, adm2: true, ex: false, adm3: true });
  let enviado = null;
  const n = await R.avisarRelatoNovo(db, auth, 'rel123', 'erro', async (_db, aviso) => { enviado = aviso; return { enviados: 2 }; });
  assert.equal(n, 2);
  assert.deepEqual([...enviado.recipientUids].sort(), ['adm1', 'adm2']);
  assert.equal(enviado.dedupeKey, 'relato_novo_rel123');
  assert.equal(enviado.draft.data.tipo, 'aviso_geral');
  assert.match(enviado.draft.body, /^Algo não funciona\./);
});

test('relato novo: ninguém ligado não envia; erro no envio não derruba o relato', async () => {
  let chamou = false;
  assert.equal(await R.avisarRelatoNovo(bancoCom({}), authCom({}), 'r1', 'duvida', async () => { chamou = true; return { enviados: 0 }; }), 0);
  assert.equal(chamou, false);
  const db = bancoCom({ adm1: { relatoNovo: true } });
  assert.equal(await R.avisarRelatoNovo(db, authCom({ adm1: true }), 'r1', 'duvida', async () => { throw new Error('fila fora'); }), 0);
});

test('resumo diário: só com relato aberto e um por dia (horário de Brasília)', async () => {
  const prefs = { adm1: { resumoDiario: true } };
  const auth = authCom({ adm1: true });
  let aviso = null;
  const enviar = async (_db, a) => { aviso = a; return { enviados: 1 }; };
  assert.deepEqual(await R.enviarResumoRelatos(bancoCom(prefs, 0), auth, Date.UTC(2026, 11, 3, 15), enviar), { abertos: 0, enviados: 0 });
  assert.equal(aviso, null);
  assert.deepEqual(await R.enviarResumoRelatos(bancoCom(prefs, 2), auth, Date.UTC(2026, 11, 4, 2), enviar), { abertos: 2, enviados: 1 });
  assert.equal(aviso.dedupeKey, 'relatos_resumo_2026-12-03');
  assert.equal(aviso.draft.body, '2 relatos estão sem resposta no painel.');
});

test('resposta: limpa caracteres de controle, mantém quebras e respeita o tamanho', () => {
  assert.equal(S.parseResposta('  Oi,\r\nJá corrigimos.\u0007 '), 'Oi,\nJá corrigimos.');
  assert.equal(S.parseResposta('a'), null);
  assert.equal(S.parseResposta('x'.repeat(2001)), null);
  assert.equal(S.parseResposta(5), null);
});

test('relato antigo sem respostas lê lista vazia; respostas inválidas são descartadas', () => {
  const base = { uid: 'u1', categoria: 'erro', texto: 'oi', status: 'aberto' };
  assert.deepEqual(S.lerRelato('r1', base).respostas, []);
  const r = S.lerRelato('r1', { ...base, respostas: [{ texto: 'Já corrigimos', em: 5, por: 'adm1', canal: 'email' }, 'lixo', { texto: '' }] });
  assert.deepEqual(r.respostas, [{ texto: 'Já corrigimos', em: 5, por: 'adm1', canal: 'email', autor: 'equipe' }]);
  const u = S.lerRelato('r1', { ...base, respostas: [{ texto: 'Ainda não deu', em: 6, por: '', canal: 'app', autor: 'usuario' }] });
  assert.deepEqual(u.respostas, [{ texto: 'Ainda não deu', em: 6, por: '', canal: 'app', autor: 'usuario' }]);
});

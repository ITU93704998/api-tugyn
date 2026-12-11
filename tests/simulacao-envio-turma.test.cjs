// ROBÔ DE SIMULAÇÃO DO ENVIO DE PARTIDAS PARA A TURMA (servidor: partidaEnvio.ts)
// ===============================================================================
// Simula semanas de uma turma: o organizador (em dois celulares), o organizador temporário e membros comuns enviam
// partidas, corrigem gols, tiram e põem jogadores, reenviam o mesmo conteúdo (resposta perdida), enviam de um celular
// desatualizado e depois substituem de propósito, enviam depois do prazo; membros saem da turma, voltam ou excluem a
// conta; a turma é encerrada e reaberta; o tempo passa (vira o dia, a temporada e o ano). Cada envio passa pela MESMA
// transação do servidor (enviarPartida), num Firestore em memória.
//
// Antes de cada envio, o robô PREVÊ por conta própria (sem usar a lógica do servidor) se ele deve ser aceito, recusado
// (e com qual motivo) ou confirmado sem mudança. Depois de cada passo, confere que:
//   - os números de cada membro (gols, jogos, assistências e os de goleiro), no geral e por temporada, são exatamente os
//     iniciais mais a soma das partidas que estão valendo;
//   - o resumo da turma mostra os mesmos números dos membros;
//   - cada partida tem os totais iguais à soma da lista, a revisão certa, e o dia, a temporada e o prazo nunca mudam;
//   - recusa e reenvio idêntico não escrevem nada; todo membro alterado fica pendente para o recálculo do perfil.
//
// Rodar:
//   npm test                                          → ~60 turmas (semente nova a cada vez)
//   SIMULACAO_TURMAS=2000 node --test tests/simulacao-envio-turma.test.cjs   → modo longo
//   SIMULACAO_SEMENTE=123 ...                         → repete exatamente a mesma bateria (a semente sai na falha)
// No PowerShell: $env:SIMULACAO_TURMAS=2000; node --test tests/simulacao-envio-turma.test.cjs
//
// Quando falha, o robô REDUZ a sequência até o menor caso que ainda quebra e imprime a semente e os passos.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));

const TURMAS = Number(process.env.SIMULACAO_TURMAS) || 60;
const SEMENTE = process.env.SIMULACAO_SEMENTE ? Number(process.env.SIMULACAO_SEMENTE) : (Date.now() % 1e9);
const HORA = 3_600_000;
const DIA = 24 * HORA;
const FUSO = -3 * HORA;

// ─── Sorteio com semente ──────────────────────────────────────────────────────
const mulberry32 = (a) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const dado = (rnd) => ({
  rnd,
  int: (min, max) => min + Math.floor(rnd() * (max - min + 1)),
  pick: (lista) => (lista.length ? lista[Math.floor(rnd() * lista.length)] : undefined),
  chance: (p) => rnd() < p,
});

// ─── Módulos do servidor ──────────────────────────────────────────────────────
function load(file, dependencies) {
  const module = { exports: {} };
  const source = ts.transpileModule(fs.readFileSync(path.join(root, 'api/_lib', file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(source, { exports: module.exports, module, require: (name) => { if (!(name in dependencies)) throw Error(name); return dependencies[name]; }, Date, Intl, JSON, console: { log() {}, error() {}, warn() {} }, process });
  return module.exports;
}
const relogio = { agora: 0 };
const carimbo = (ms) => ({ toMillis: () => ms });
const SERVER = { servidor: true };
const inc = (n) => ({ incremento: n });
const validation = { isSafeUid: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) };
const estatisticas = load('estatisticas.ts', { './validation': validation });
const firestore = { FieldValue: { serverTimestamp: () => SERVER, increment: inc }, Timestamp: { fromMillis: (ms) => carimbo(ms) } };
const financeiroRecebimentos = load('financeiroRecebimentos.ts', { './validation': validation });
const novidadesServidor = { novidadeLigadaNoServidor: async () => false };
const mod = load('partidaEnvio.ts', { 'firebase-admin/firestore': firestore, './estatisticas': estatisticas, './validation': validation, './financeiroRecebimentos': financeiroRecebimentos, './novidadesServidor': novidadesServidor });

// ─── Firestore em memória (transação, incrementos, campos com ponto) ──────────
const clonar = (v) => (Array.isArray(v) ? v.map(clonar) : v && typeof v === 'object' && typeof v.toMillis !== 'function' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonar(x)])) : v);
const serializar = (docs) => JSON.stringify([...docs].map(([k, v]) => [k, v]), (_, v) => (v && typeof v.toMillis === 'function' ? `@${v.toMillis()}` : v));
function fakeDb(docs) {
  const valor = (v) => (v === SERVER ? carimbo(relogio.agora) : v);
  const setCampo = (obj, caminho, v) => {
    const partes = caminho.split('.');
    let o = obj;
    for (const p of partes.slice(0, -1)) o = o[p] = typeof o[p] === 'object' && o[p] !== null ? o[p] : {};
    const ultimo = partes[partes.length - 1];
    o[ultimo] = v && typeof v === 'object' && 'incremento' in v ? (typeof o[ultimo] === 'number' ? o[ultimo] : 0) + v.incremento : valor(v);
  };
  const snap = (key) => { const d = docs.get(key); return { exists: !!d, data: () => (d ? clonar(d) : undefined), get: (c) => c.split('.').reduce((o, k) => o?.[k], d) }; };
  const escritas = [];
  const db = {
    doc: (key) => ({ key }),
    runTransaction: async (fn) => {
      const ops = [];
      const tx = { get: async (r) => snap(r.key), set: (r, data, opts) => ops.push(['set', r.key, data, opts]), update: (r, data) => ops.push(['update', r.key, data]) };
      const out = await fn(tx);
      for (const [op, key, data, opts] of ops) {
        escritas.push([op, key]);
        if (op === 'update' && !docs.has(key)) throw Error('documento não existe: ' + key);
        const base = op === 'set' && !opts?.merge ? {} : clonar(docs.get(key) ?? {});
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
  return { db, escritas };
}

class Falha extends Error {}
const exigir = (cond, msg) => { if (!cond) throw new Falha(msg); };

// ─── A turma ──────────────────────────────────────────────────────────────────
const T = 'turmas/t1';
const CAMPOS = ['gols', 'assistencias', 'jogosComoGoleiro', 'golsSofridosComoGoleiro', 'jogosSemSofrerGol', 'defesasComoGoleiro'];
const TODOS = ['jogos', ...CAMPOS];
const ref = { turma: T, participante: (id) => `${T}/participantes/${id}`, partida: (id) => `${T}/partidas/${id}`, resumo: `${T}/resumo/atual`, pendentes: 'recalculosPendentes/t1' };
const pad = (n) => String(n).padStart(2, '0');
const diaBR = (ms) => { const b = new Date(ms + FUSO); return `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())}`; };
const temporadaDe = (dia) => `t${dia.slice(0, 4)}_${Math.floor((Number(dia.slice(5, 7)) - 1) / 2) + 1}`;

/** Normaliza a lista como o servidor deve gravar: só membros, um por pessoa (números somados), em ordem de id. */
function normalizar(brutos) {
  const por = new Map();
  for (const j of brutos) {
    if (!j.participanteId) continue;
    const e = por.get(j.participanteId);
    if (e) { for (const c of ['gols_partida', 'assistencias', 'jogosComoGoleiro', 'golsSofridosComoGoleiro', 'jogosSemSofrerGol', 'defesasComoGoleiro']) e[c] += j[c]; continue; }
    por.set(j.participanteId, { ...j });
  }
  return [...por.values()].sort((a, b) => a.participanteId.localeCompare(b.participanteId));
}
const numerosDe = (j) => ({ gols: j.gols_partida, assistencias: j.assistencias, jogosComoGoleiro: j.jogosComoGoleiro, golsSofridosComoGoleiro: j.golsSofridosComoGoleiro, jogosSemSofrerGol: j.jogosSemSofrerGol, defesasComoGoleiro: j.defesasComoGoleiro });
/** Conteúdo que importa para "mudou?": o que o servidor compara (nome, formato e a lista normalizada) mais as faltas. */
const conteudo = (corpo) => JSON.stringify([corpo.partida.nome, corpo.partida.jogadoresPorTime, corpo.partida.metodoSorteio, corpo.partida.gerado, normalizar(corpo.jogadores)]);
const faltasDe = (corpo) => {
  if (!Array.isArray(corpo.partida.faltaram)) return null;
  const jogaram = new Set(corpo.jogadores.map((j) => j.participanteId).filter(Boolean));
  return [...new Set(corpo.partida.faltaram)].filter((id) => !jogaram.has(id)).sort();
};

function criarTurma(d) {
  const docs = new Map();
  const membros = Array.from({ length: d.int(4, 12) }, (_, i) => `m${i + 1}`);
  const base = {};
  for (const id of ['org', ...membros]) {
    const n = { jogos: d.int(0, 30) };
    for (const c of CAMPOS) n[c] = d.int(0, 20);
    base[id] = { ...n, temporadas: { t2026_6: { jogos: d.int(0, 5), gols: d.int(0, 5) } } };
    docs.set(ref.participante(id), { status: 'aprovado', ...clonar(base[id]), aprovadoEm: carimbo(relogio.agora - 90 * DIA) });
  }
  docs.set(ref.participante('pend'), { status: 'pendente' });
  // Nem todo membro está no resumo (os mais novos ainda não entraram).
  const noResumo = ['org', ...membros].filter(() => d.chance(0.8));
  docs.set(ref.resumo, { membros: Object.fromEntries(noResumo.map((id) => [id, { nome: id, ...Object.fromEntries(TODOS.map((c) => [c, base[id][c]])) }])) });
  docs.set(ref.turma, { creatorId: 'org', participantes: ['org', ...membros], status: 'ativa' });
  return { docs, membros, base };
}

// ─── Conferências depois de cada passo ────────────────────────────────────────
function conferir(m) {
  const { docs } = m;
  // Soma do que está valendo: a última versão aceita de cada partida (guardada pelo robô, não lida do servidor).
  const soma = new Map();
  for (const [pid, of] of m.oficiais) {
    for (const j of of.jogadores) {
      const s = soma.get(j.participanteId) ?? { geral: Object.fromEntries(TODOS.map((c) => [c, 0])), temp: {} };
      const n = { jogos: 1, ...numerosDe(j) };
      s.temp[of.temporada] ??= Object.fromEntries(TODOS.map((c) => [c, 0]));
      for (const c of TODOS) { s.geral[c] += n[c]; s.temp[of.temporada][c] += n[c]; }
      soma.set(j.participanteId, s);
    }
    // A partida gravada.
    const p = docs.get(ref.partida(pid));
    exigir(p, `${pid}: a partida aceita não está gravada`);
    exigir(JSON.stringify(p.jogadores.map((j) => [j.participanteId, ...Object.values(numerosDe(j))])) === JSON.stringify(of.jogadores.map((j) => [j.participanteId, ...Object.values(numerosDe(j))])), `${pid}: lista gravada diferente da última aceita`);
    exigir(p.totalGols === of.jogadores.reduce((s, j) => s + j.gols_partida, 0) && p.totalAssistencias === of.jogadores.reduce((s, j) => s + j.assistencias, 0) && p.totalJogadores === of.jogadores.length, `${pid}: totais da partida não batem com a lista`);
    exigir(p.revisao === of.revisao, `${pid}: revisão ${p.revisao}, esperado ${of.revisao}`);
    exigir(p.temporada === of.temporada && p.diaDoJogo === of.dia, `${pid}: temporada/dia mudaram (${p.temporada} ${p.diaDoJogo}, esperado ${of.temporada} ${of.dia})`);
    const prazo = p.corrigivelAte?.toMillis?.();
    exigir(prazo === of.prazo, `${pid}: o prazo de correção mudou`);
    exigir(prazo > of.primeiroEnvio && prazo <= of.primeiroEnvio + 35 * HORA, `${pid}: prazo fora da janela (até 35 h depois do 1º envio)`);
    exigir(JSON.stringify(p.faltaram ?? null) === JSON.stringify(of.faltaram), `${pid}: faltas ${JSON.stringify(p.faltaram)}, esperado ${JSON.stringify(of.faltaram)}`);
  }
  for (const k of docs.keys()) if (k.startsWith(`${T}/partidas/`)) exigir(m.oficiais.has(k.slice(`${T}/partidas/`.length)), `partida gravada sem ter sido aceita: ${k}`);
  // Números de cada membro (os excluídos não têm mais documento).
  const resumo = docs.get(ref.resumo).membros;
  for (const id of Object.keys(m.base)) {
    const doc = docs.get(ref.participante(id));
    if (!doc) continue;
    const s = soma.get(id);
    for (const c of TODOS) {
      const esperado = m.base[id][c] + (s?.geral[c] ?? 0) - (m.perdidos.get(id)?.[c] ?? 0);
      exigir(doc[c] === esperado, `${id}: ${c} = ${doc[c]}, esperado ${esperado} (iniciais + partidas valendo)`);
      if (resumo[id]) exigir(resumo[id][c] === doc[c], `resumo da turma: ${id} com ${c} = ${resumo[id][c]}, mas o membro tem ${doc[c]}`);
    }
    const temporadas = new Set([...Object.keys(doc.temporadas ?? {}), ...Object.keys(s?.temp ?? {})]);
    for (const t of temporadas) {
      for (const c of TODOS) {
        const esperado = (m.base[id].temporadas[t]?.[c] ?? 0) + (s?.temp[t]?.[c] ?? 0) - (m.perdidosTemp.get(`${id}|${t}`)?.[c] ?? 0);
        exigir((doc.temporadas?.[t]?.[c] ?? 0) === esperado, `${id}: temporada ${t} ${c} = ${doc.temporadas?.[t]?.[c] ?? 0}, esperado ${esperado}`);
      }
    }
  }
  const pend = docs.get(ref.pendentes)?.pendentes ?? {};
  for (const id of m.alterados) exigir(pend[id], `${id} teve números alterados e não ficou pendente para o recálculo do perfil`);
}

// ─── Previsão do resultado de um envio (lógica própria do robô) ───────────────
function prever(m, quem, corpo) {
  const { docs } = m;
  const turma = docs.get(ref.turma);
  const agora = relogio.agora;
  if (quem !== 'org') {
    const o = turma.organizadorTemporario;
    const doc = docs.get(ref.participante(quem));
    const valido = o?.uid === quem && turma.participantes.includes(quem) && agora < o.desde.toMillis() + DIA && !(doc?.aprovadoEm?.toMillis() > o.desde.toMillis());
    if (!valido) return { code: 'sem_permissao' };
  }
  const gravada = docs.get(ref.partida(corpo.partidaId));
  if (turma.status === 'encerrada' && !gravada) return { code: 'turma_encerrada' };
  const antes = new Set((gravada?.jogadores ?? []).map((j) => j.participanteId));
  for (const j of normalizar(corpo.jogadores)) {
    const doc = docs.get(ref.participante(j.participanteId));
    if (!doc || (doc.status !== 'aprovado' && !antes.has(j.participanteId))) return { code: 'jogador_fora' };
  }
  const of = m.oficiais.get(corpo.partidaId);
  const faltas = faltasDe(corpo);
  if (of && of.conteudo === conteudo(corpo) && (faltas === null || JSON.stringify(faltas) === JSON.stringify(of.faltaram ?? []))) return { ok: true, alterado: false };
  const rev = corpo.revisaoEsperada ?? null;
  if (of ? rev !== of.revisao : rev !== null && rev !== 0) return { code: 'partida_desatualizada', revisaoAtual: of?.revisao ?? 0 };
  if (of && of.prazo <= agora) return { code: 'prazo_encerrado' };
  return { ok: true, alterado: true };
}

// ─── Ações ────────────────────────────────────────────────────────────────────
const membrosAprovados = (m) => [...m.membros, 'org'].filter((id) => m.docs.get(ref.participante(id))?.status === 'aprovado');
function jogadorAoAcaso(m, d, id) {
  const goleiro = d.chance(0.2);
  return {
    id: `j-${id}`, participanteId: id, nomeJogador: `Jogador ${id}`, pago: d.chance(0.5),
    gols_partida: d.int(0, 4), assistencias: d.int(0, 3), nivelHabilidade: d.int(1, 5), vezesJogadas: d.int(0, 6), timeJogando: d.int(1, 3),
    jogosComoGoleiro: goleiro ? d.int(1, 3) : 0, golsSofridosComoGoleiro: goleiro ? d.int(0, 6) : 0, jogosSemSofrerGol: goleiro ? d.int(0, 1) : 0, defesasComoGoleiro: goleiro ? d.int(0, 8) : 0,
  };
}
function listaAoAcaso(m, d) {
  const aprovados = membrosAprovados(m);
  const escolhidos = aprovados.filter(() => d.chance(0.6));
  if (!escolhidos.length) escolhidos.push(d.pick(aprovados));
  // De vez em quando um que não pode (pedido pendente, saiu, excluiu a conta): o servidor tem de recusar.
  if (d.chance(0.06)) escolhidos.push(d.pick(['pend', ...m.membros]));
  const lista = escolhidos.map((id) => jogadorAoAcaso(m, d, id));
  if (d.chance(0.15)) lista.push({ ...jogadorAoAcaso(m, d, escolhidos[0]), id: `j-${escolhidos[0]}-2` }); // repetido: soma
  for (let i = d.int(0, 3); i > 0; i--) lista.push({ id: `conv-${i}`, nomeJogador: `Convidado ${i}`, gols_partida: d.int(0, 3), assistencias: 0 }); // convidado: não conta
  return lista;
}
const faltasAoAcaso = (m, d) => (d.chance(0.3) ? null : membrosAprovados(m).filter(() => d.chance(0.15)));

function corrigirLista(m, d, lista) {
  const nova = lista.map((j) => ({ ...j }));
  const comPid = nova.filter((j) => j.participanteId);
  const tipo = d.int(1, 5);
  if (tipo === 1 && comPid.length) { const j = d.pick(comPid); j.gols_partida = d.int(0, 6); }
  else if (tipo === 2 && comPid.length > 1) { const j = d.pick(comPid); nova.splice(nova.indexOf(j), 1); }
  else if (tipo === 3) { const fora = membrosAprovados(m).filter((id) => !nova.some((j) => j.participanteId === id)); if (fora.length) nova.push(jogadorAoAcaso(m, d, d.pick(fora))); }
  else if (tipo === 4 && comPid.length) { const j = d.pick(comPid); j.assistencias = d.int(0, 4); j.defesasComoGoleiro = d.int(0, 5); }
  else if (comPid.length) { const j = d.pick(comPid); j.pago = !j.pago; }
  return nova;
}

/** Envia pelo servidor, confere com a previsão e atualiza o que o aparelho sabe. */
async function enviar(m, d, quem, aparelho, corpo, { perderResposta = false } = {}) {
  const esperado = prever(m, quem, corpo);
  const antes = serializar(m.docs);
  const nEscritas = m.escritas.length;
  const parsed = mod.parsePartidaEnviada(corpo);
  exigir(parsed.ok, `o servidor recusou o formato do envio: ${parsed.error}`);
  const r = await mod.enviarPartida(m.db, quem, parsed.value, relogio.agora);
  const resumoR = r.ok ? (r.alterado ? `aceito (rev ${r.revisao})` : 'sem mudança') : `recusado: ${r.code}`;
  const resumoE = esperado.ok ? (esperado.alterado ? 'aceito' : 'sem mudança') : `recusado: ${esperado.code}`;
  exigir(r.ok === Boolean(esperado.ok) && (r.ok ? r.alterado === esperado.alterado : r.code === esperado.code), `${corpo.partidaId}: servidor respondeu "${resumoR}", esperado "${resumoE}"`);
  if (!r.ok || !r.alterado) {
    exigir(serializar(m.docs) === antes && m.escritas.length === nEscritas, `${corpo.partidaId}: ${resumoR} mas escreveu no banco`);
    if (r.code === 'partida_desatualizada') { exigir(r.revisaoAtual === esperado.revisaoAtual, `revisão atual devolvida ${r.revisaoAtual}, esperado ${esperado.revisaoAtual}`); m.aparelhos[aparelho].avisos.set(corpo.partidaId, r.revisaoAtual); }
    if (r.ok && !perderResposta) m.aparelhos[aparelho].sabe.set(corpo.partidaId, { rev: r.revisao, corpo });
    return resumoR;
  }
  // Aceito: a sombra passa a ter esta versão.
  const anterior = m.oficiais.get(corpo.partidaId);
  const jogadores = normalizar(corpo.jogadores);
  const dataMs = Date.parse(corpo.partida.data);
  const dia = anterior?.dia ?? (diaBR(dataMs) > diaBR(relogio.agora) ? diaBR(relogio.agora) : diaBR(dataMs));
  const faltas = faltasDe(corpo);
  const prazo = anterior?.prazo ?? m.docs.get(ref.partida(corpo.partidaId)).corrigivelAte.toMillis();
  m.oficiais.set(corpo.partidaId, {
    jogadores, corpo, conteudo: conteudo(corpo), revisao: (anterior?.revisao ?? 0) + 1, dia, temporada: anterior?.temporada ?? temporadaDe(dia),
    prazo, primeiroEnvio: anterior?.primeiroEnvio ?? relogio.agora, faltaram: faltas ?? anterior?.faltaram ?? null,
  });
  exigir(r.revisao === (anterior?.revisao ?? 0) + 1, `revisão devolvida ${r.revisao}`);
  // Quem teve números alterados (e ainda tem documento) fica pendente para o recálculo do perfil.
  const chave = (j) => JSON.stringify(numerosDe(j));
  const antesPor = new Map((anterior?.jogadores ?? []).map((j) => [j.participanteId, chave(j)]));
  const agoraPor = new Map(jogadores.map((j) => [j.participanteId, chave(j)]));
  for (const id of new Set([...antesPor.keys(), ...agoraPor.keys()])) {
    if (antesPor.get(id) === agoraPor.get(id)) continue;
    if (m.docs.get(ref.participante(id))) m.alterados.add(id);
  }
  if (!perderResposta) m.aparelhos[aparelho].sabe.set(corpo.partidaId, { rev: r.revisao, corpo });
  return resumoR;
}

const corpoNovo = (m, d, pid) => ({
  turmaId: 't1', partidaId: pid,
  partida: { nome: `Partida ${pid}`, data: new Date(relogio.agora - d.int(0, 5) * HORA).toISOString(), jogadoresPorTime: d.pick([5, 6, '7']), metodoSorteio: d.pick(['ordem', 'aleatorio', 'habilidade']), gerado: true, modalidade: d.pick(['futebol', 'futsal', null]), faltaram: faltasAoAcaso(m, d) },
  jogadores: listaAoAcaso(m, d),
});
const aparelhoDe = (m, d) => d.pick(['orgA', 'orgA', 'orgB', ...(m.docs.get(ref.turma).organizadorTemporario ? ['temp'] : [])]);
const donoDoAparelho = (m, ap) => (ap === 'temp' ? m.docs.get(ref.turma).organizadorTemporario?.uid ?? 'org' : 'org');

const ACOES = {
  async nova(m, d) {
    const pid = `p${++m.proximaPartida}`;
    const ap = aparelhoDe(m, d);
    const corpo = { ...corpoNovo(m, d, pid), revisaoEsperada: d.chance(0.8) ? 0 : null };
    return `${ap} envia ${pid} nova: ${await enviar(m, d, donoDoAparelho(m, ap), ap, corpo)}`;
  },
  async corrigir(m, d) {
    const ap = aparelhoDe(m, d);
    const conhecidas = [...m.aparelhos[ap].sabe.keys()];
    if (!conhecidas.length) return ACOES.nova(m, d);
    const pid = d.pick(conhecidas);
    const { rev, corpo } = m.aparelhos[ap].sabe.get(pid);
    const novo = { ...corpo, partida: { ...corpo.partida, faltaram: d.chance(0.3) ? faltasAoAcaso(m, d) : corpo.partida.faltaram, nome: d.chance(0.1) ? `${corpo.partida.nome}!` : corpo.partida.nome }, jogadores: corrigirLista(m, d, corpo.jogadores), revisaoEsperada: rev };
    return `${ap} corrige ${pid} (sabe rev ${rev}): ${await enviar(m, d, donoDoAparelho(m, ap), ap, novo)}`;
  },
  async reenviar(m, d) {
    const ap = aparelhoDe(m, d);
    const conhecidas = [...m.aparelhos[ap].sabe.keys()];
    if (!conhecidas.length) return ACOES.nova(m, d);
    const pid = d.pick(conhecidas);
    const { rev, corpo } = m.aparelhos[ap].sabe.get(pid);
    return `${ap} reenvia ${pid} igual (rev ${rev}): ${await enviar(m, d, donoDoAparelho(m, ap), ap, { ...corpo, revisaoEsperada: rev })}`;
  },
  async respostaPerdida(m, d) {
    // Envia uma correção e a resposta se perde: o aparelho não fica sabendo da revisão nova e tenta de novo igual.
    const ap = 'orgA';
    const conhecidas = [...m.aparelhos[ap].sabe.keys()];
    if (!conhecidas.length) return ACOES.nova(m, d);
    const pid = d.pick(conhecidas);
    const { rev, corpo } = m.aparelhos[ap].sabe.get(pid);
    const novo = { ...corpo, jogadores: corrigirLista(m, d, corpo.jogadores), revisaoEsperada: rev };
    const r1 = await enviar(m, d, 'org', ap, novo, { perderResposta: true });
    const r2 = await enviar(m, d, 'org', ap, novo);
    return `${ap} corrige ${pid}, a resposta se perde (${r1}) e reenvia igual: ${r2}`;
  },
  async substituir(m, d) {
    // Depois do aviso "alterada em outro aparelho", a pessoa confere e substitui de propósito.
    const ap = d.pick(['orgA', 'orgB']);
    const avisos = [...m.aparelhos[ap].avisos.keys()].filter((pid) => m.aparelhos[ap].sabe.has(pid));
    if (!avisos.length) return ACOES.corrigir(m, d);
    const pid = d.pick(avisos);
    const rev = m.aparelhos[ap].avisos.get(pid);
    m.aparelhos[ap].avisos.delete(pid);
    const { corpo } = m.aparelhos[ap].sabe.get(pid);
    return `${ap} substitui ${pid} com a rev ${rev}: ${await enviar(m, d, 'org', ap, { ...corpo, jogadores: corrigirLista(m, d, corpo.jogadores), revisaoEsperada: rev })}`;
  },
  async abrirDaTurma(m, d) {
    // O outro celular abre a partida como está na turma (fica sabendo da revisão atual).
    const ap = d.pick(['orgA', 'orgB']);
    const pid = d.pick([...m.oficiais.keys()]);
    if (!pid) return ACOES.nova(m, d);
    const of = m.oficiais.get(pid);
    m.aparelhos[ap].sabe.set(pid, { rev: of.revisao, corpo: of.corpo });
    return `${ap} abre ${pid} da turma (rev ${of.revisao})`;
  },
  async intruso(m, d) {
    const quem = d.pick(m.membros);
    return `${quem} (membro comum) tenta enviar: ${await enviar(m, d, quem, 'intruso', { ...corpoNovo(m, d, `p${m.proximaPartida + 1}`), revisaoEsperada: 0 })}`;
  },
  async temporario(m, d) {
    const turma = m.docs.get(ref.turma);
    const quem = d.pick(m.membros.filter((id) => turma.participantes.includes(id)));
    if (!quem) return null;
    turma.organizadorTemporario = { uid: quem, desde: carimbo(relogio.agora) };
    m.aparelhos.temp = { sabe: new Map(), avisos: new Map() };
    return `org escolhe ${quem} como organizador temporário`;
  },
  async sair(m, d) {
    const turma = m.docs.get(ref.turma);
    const quem = d.pick(m.membros.filter((id) => turma.participantes.includes(id)));
    if (!quem) return null;
    turma.participantes = turma.participantes.filter((x) => x !== quem);
    m.docs.get(ref.participante(quem)).status = 'saiu';
    return `${quem} sai da turma`;
  },
  async voltar(m, d) {
    const turma = m.docs.get(ref.turma);
    const quem = d.pick(m.membros.filter((id) => !turma.participantes.includes(id) && m.docs.get(ref.participante(id))));
    if (!quem) return ACOES.sair(m, d);
    turma.participantes.push(quem);
    Object.assign(m.docs.get(ref.participante(quem)), { status: 'aprovado', aprovadoEm: carimbo(relogio.agora) });
    return `${quem} volta para a turma`;
  },
  async excluirConta(m, d) {
    const quem = d.pick(m.membros.filter((id) => m.docs.get(ref.participante(id))));
    if (!quem || d.chance(0.6)) return null;
    const turma = m.docs.get(ref.turma);
    turma.participantes = turma.participantes.filter((x) => x !== quem);
    m.docs.delete(ref.participante(quem));
    return `${quem} exclui a conta`;
  },
  async encerrar(m, d) {
    const turma = m.docs.get(ref.turma);
    if (turma.status !== 'encerrada' && d.chance(0.5)) return null;
    turma.status = turma.status === 'encerrada' ? 'ativa' : 'encerrada';
    return turma.status === 'encerrada' ? 'org encerra a turma' : 'org reabre a turma';
  },
  async tempo(m, d) {
    const salto = d.pick([d.int(1, 6) * HORA, d.int(1, 6) * HORA, d.int(12, 40) * HORA, d.int(3, 20) * DIA, d.int(40, 70) * DIA]);
    relogio.agora += salto;
    return `passam ${Math.round(salto / HORA)} h (agora ${diaBR(relogio.agora)})`;
  },
};
const PESOS = { nova: 14, corrigir: 24, reenviar: 8, respostaPerdida: 4, substituir: 6, abrirDaTurma: 8, intruso: 2, temporario: 2, sair: 3, voltar: 2, excluirConta: 1, encerrar: 1, tempo: 4 };
const SORTEIO = Object.entries(PESOS).flatMap(([a, p]) => Array(p).fill(a));

// ─── Uma turma ────────────────────────────────────────────────────────────────
function gerarPassos(semente) {
  const d = dado(mulberry32(semente ^ 0x5bd1e995));
  return Array.from({ length: d.int(20, 90) }, () => ({ acao: d.pick(SORTEIO), s: d.int(1, 2 ** 31 - 1) }));
}

async function jogar(semente, passos, log = []) {
  relogio.agora = Date.parse('2026-11-02T22:00:00Z') + Math.floor(mulberry32(semente)() * 40) * DIA;
  const d0 = dado(mulberry32(semente ^ 0x77));
  const turma = criarTurma(d0);
  const { db, escritas } = fakeDb(turma.docs);
  const m = {
    ...turma, db, escritas, oficiais: new Map(), alterados: new Set(), proximaPartida: 0,
    // Números que a conta não guarda mais porque o membro excluiu a conta (nunca acontece: sem documento não há conferência).
    perdidos: new Map(), perdidosTemp: new Map(),
    aparelhos: { orgA: { sabe: new Map(), avisos: new Map() }, orgB: { sabe: new Map(), avisos: new Map() }, temp: { sabe: new Map(), avisos: new Map() }, intruso: { sabe: new Map(), avisos: new Map() } },
  };
  conferir(m);
  for (let n = 0; n < passos.length; n++) {
    const d = dado(mulberry32(passos[n].s));
    relogio.agora += d.int(1, 50) * 60_000;
    try {
      const descricao = await ACOES[passos[n].acao](m, d);
      if (descricao === null) continue;
      log.push(`${n}: ${descricao}`);
      conferir(m);
    } catch (err) {
      throw Object.assign(err instanceof Falha ? err : new Falha(`${passos[n].acao} deu erro: ${err.stack ?? err}`), { passo: n, log });
    }
  }
}

// SIMULACAO_RESUMO=1: mostra quantas vezes cada situação aconteceu (para conferir que o robô passa por todas).
const resumo = new Map();
const contar = (log) => {
  if (!process.env.SIMULACAO_RESUMO) return;
  for (const l of log) for (const k of [...l.matchAll(/(aceito|sem mudança|recusado: \w+|sai da turma|volta para a turma|exclui a conta|organizador temporário envia|temp envia|temp corrige|encerra a turma|passam)/g)].map((x) => x[1])) resumo.set(k, (resumo.get(k) ?? 0) + 1);
};
const tentar = async (semente, passos) => {
  const log = [];
  try { await jogar(semente, passos, log); return null; } catch (err) { return err; } finally { contar(log); }
};

async function reduzir(semente, passos, erro) {
  const assinatura = (e) => String(e.message).replace(/[0-9]+/g, '#').slice(0, 60);
  const alvo = assinatura(erro);
  let atual = passos.slice(0, (erro.passo ?? passos.length - 1) + 1);
  let ultimo = erro;
  for (let bloco = Math.ceil(atual.length / 2); bloco >= 1; bloco = bloco === 1 ? 0 : Math.ceil(bloco / 2)) {
    for (let i = 0; i < atual.length;) {
      const teste = [...atual.slice(0, i), ...atual.slice(i + bloco)];
      const e = await tentar(semente, teste);
      if (e && assinatura(e) === alvo) { atual = teste.slice(0, (e.passo ?? teste.length - 1) + 1); ultimo = e; } else i += bloco;
    }
  }
  return { passos: atual, erro: ultimo };
}

test(`simulação: ${TURMAS} turmas enviando partidas ao acaso, números sempre iguais à soma das partidas (semente ${SEMENTE})`, { timeout: 30 * 60_000 }, async () => {
  const gerador = mulberry32(SEMENTE);
  const falhas = [];
  for (let i = 0; i < TURMAS && falhas.length < 3; i++) {
    const semente = Math.floor(gerador() * 2 ** 31);
    const passos = gerarPassos(semente);
    const erro = await tentar(semente, passos);
    if (!erro) continue;
    if (!(erro instanceof Falha)) throw erro;
    const menor = await reduzir(semente, passos, erro);
    falhas.push([
      `✗ ${menor.erro.message}`,
      `  turma: semente ${semente}; menor sequência (${menor.passos.length} de ${passos.length} passos):`,
      ...(menor.erro.log ?? []).map((l) => '    ' + l),
      `  repetir: SIMULACAO_SEMENTE=${SEMENTE} SIMULACAO_TURMAS=${i + 1}`,
    ].join('\n'));
  }
  if (process.env.SIMULACAO_RESUMO) console.log([...resumo].map(([k, v]) => `${k}: ${v}`).join(' · '));
  assert.equal(falhas.length, 0, '\n' + falhas.join('\n\n'));
});

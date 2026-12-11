// ROBÔ DE SIMULAÇÃO DA LISTA DE ESPERA DO JOGO DO DIA (app: listaDeEspera.ts · servidor: listaDeEspera.ts + regras)
// ==================================================================================================================
// Simula o dia de jogo de uma turma com "Vagas por jogo": o organizador abre a partida; os membros tocam em "Eu vou",
// "Entrar na fila", "Desistir" e "Sair da fila" olhando a tela que têm (que pode estar DESATUALIZADA: só relê ao puxar
// para atualizar, depois de gravar ou quando dá erro); o organizador muda as vagas (inclusive para menos que os
// confirmados ou sem limite), tira gente da fila, coloca alguém em 1º, passa da fila para a lista, encerra, reabre e
// cancela; membros saem da turma (ou são removidos) e voltam; o horário do jogo chega. Cada gravação passa por um MODELO
// das regras do Firestore (bloco `jogos` do firestore.rules) e, quando aceita, dispara a Cloud Function que sobe a fila
// (promoverListaDeEspera, a MESMA do servidor). A função roda atrasada, fora de ordem e às vezes repetida (como no
// Firebase: pelo menos uma vez). As decisões da tela usam o MESMO código do app (acaoAoConfirmar, posicaoNaFila).
//
// A cada gravação aceita, confere que:
//   - nenhuma confirmação nova passa das vagas;
//   - quem sobe da fila (daEspera) estava na fila, e sobe na ordem da fila do app (1º colocado em 1º, depois chegada);
//   - ninguém sobe depois do horário do jogo nem com a partida encerrada ou vencida.
// Depois que a função termina tudo o que tinha para fazer ("sossegou"), confere que:
//   - ninguém está ao mesmo tempo na lista e na fila, e ninguém de fora da turma está na lista ou na fila;
//   - não sobra vaga com gente esperando (partida aberta, antes do horário);
//   - quem está na fila de fato pode esperar (a partida tem limite) — senão ficaria preso numa fila que nunca anda;
//   - com vaga e fila vazia, um membro que toca em "Eu vou" (com a tela atualizada) consegue confirmar.
//
// Rodar (precisa do app ao lado, em ../tugyn; sem ele o teste é pulado):
//   npm test                                          → ~80 partidas (semente nova a cada vez)
//   SIMULACAO_PARTIDAS=3000 node --test tests/simulacao-lista-espera.test.cjs   → modo longo
//   SIMULACAO_SEMENTE=123 ...                         → repete exatamente a mesma bateria
//   SIMULACAO_RESUMO=1                                → mostra quantas vezes cada situação aconteceu
//   SIMULACAO_TUDO=1                                  → passa também pelos problemas já conhecidos (ver CONHECIDOS)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));

const PARTIDAS = Number(process.env.SIMULACAO_PARTIDAS) || 80;
const SEMENTE = process.env.SIMULACAO_SEMENTE ? Number(process.env.SIMULACAO_SEMENTE) : (Date.now() % 1e9);
const MIN = 60_000;
const HORA = 60 * MIN;
const APP_FILA = path.resolve(root, '../tugyn/src/screens/Turmas/utils/listaDeEspera.ts');

// PROBLEMAS JÁ ENCONTRADOS PELO ROBÔ E AINDA SEM CORREÇÃO: o robô evita o caminho até corrigir. Ao corrigir, APAGUE a
// linha. SIMULACAO_TUDO=1 passa por todos.
const CONHECIDOS = new Set(process.env.SIMULACAO_TUDO ? [] : [
  // (vazio: 'fila-sem-limite', achado em 2026-12-09, foi corrigido: sem limite de vagas, o servidor sobe todos da fila)
]);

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

// ─── Módulos ──────────────────────────────────────────────────────────────────
const transpilar = (arquivo) => ts.transpileModule(fs.readFileSync(arquivo, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
function load(arquivo, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(transpilar(arquivo), { exports: module.exports, module, require: (name) => { if (!(name in dependencies)) throw Error('Dependência inesperada ' + name); return dependencies[name]; }, Date, Math, JSON, console: { log() {}, error() {}, warn() {} } });
  return module.exports;
}
const relogio = { agora: 0 };
const carimbo = (ms) => ({ toMillis: () => ms });
const SERVER = { servidor: true };
const APAGAR = { apagar: true };
const validation = { isSafeUid: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) };
const SRV = load(path.join(root, 'api/_lib/listaDeEspera.ts'), { 'firebase-admin/firestore': { FieldValue: { serverTimestamp: () => SERVER, delete: () => APAGAR } }, './validation': validation });
const APP = fs.existsSync(APP_FILA) ? load(APP_FILA, {}) : null;

class Falha extends Error {}
const exigir = (cond, msg) => { if (!cond) throw new Falha(msg); };

// ─── Documentos ───────────────────────────────────────────────────────────────
const clonar = (v) => (Array.isArray(v) ? v.map(clonar) : v && typeof v === 'object' && typeof v.toMillis !== 'function' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonar(x)])) : v);
const ms = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : typeof v === 'number' ? v : 0);
const igual = (a, b) => JSON.stringify(a, (k, v) => (v && typeof v.toMillis === 'function' ? { ts: v.toMillis() } : v)) === JSON.stringify(b, (k, v) => (v && typeof v.toMillis === 'function' ? { ts: v.toMillis() } : v));
const tem = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const valorGravado = (v) => (v === SERVER ? carimbo(relogio.agora) : clonar(v));
/** Aplica um updateDoc com campos de ponto (como o Firestore): cria os mapas no caminho; APAGAR remove. */
function aplicar(doc, mudancas) {
  const novo = clonar(doc);
  for (const [caminho, v] of Object.entries(mudancas)) {
    const partes = caminho.split('.');
    let o = novo;
    for (const p of partes.slice(0, -1)) {
      if (v === APAGAR && !tem(o, p)) { o = null; break; }
      o = o[p] = o[p] && typeof o[p] === 'object' && typeof o[p].toMillis !== 'function' ? o[p] : {};
    }
    if (!o) continue;
    const ultimo = partes[partes.length - 1];
    if (v === APAGAR) delete o[ultimo];
    else o[ultimo] = v && typeof v === 'object' && v !== SERVER && typeof v.toMillis !== 'function' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, valorGravado(b)])) : valorGravado(v);
  }
  return novo;
}
const diff = (a = {}, b = {}) => {
  const ka = Object.keys(a), kb = Object.keys(b);
  return { added: kb.filter((k) => !tem(a, k)), removed: ka.filter((k) => !tem(b, k)), changed: kb.filter((k) => tem(a, k) && !igual(a[k], b[k])) };
};
const afetadas = (d) => [...d.added, ...d.removed, ...d.changed];
const soEm = (lista, permitidas) => lista.every((k) => permitidas.includes(k));
const tamanho = (o) => Object.keys(o ?? {}).length;

// ─── Modelo das regras do Firestore (turmas/{t}/jogos/{dia}, update) ──────────
function regrasUpdate(uid, antes, depois, turmaAntes, turmaDepois) {
  const agora = relogio.agora;
  const mudou = afetadas(diff(antes, depois));
  const org = uid === turmaAntes.creatorId;
  const membro = turmaAntes.participantes.includes(uid);
  const ativa = (turmaAntes.status ?? 'ativa') === 'ativa';
  const noPrazo = !tem(antes, 'expiraEm') || agora < ms(antes.expiraEm);
  const vagasValidas = (v) => Number.isInteger(v) && v >= 2 && v <= 60;
  const esperaAntes = antes.espera ?? {};
  const confirmacaoValida = (c, a) => c && typeof c === 'object'
    && soEm(Object.keys(c), ['nome', 'urlPhoto', 'em', 'convidados', 'daEspera'])
    && (!tem(c, 'daEspera') || (a && c.daEspera === a.daEspera))
    && typeof c.nome === 'string' && c.nome.length >= 1 && c.nome.length <= 60
    && typeof c.urlPhoto === 'string' && c.urlPhoto.length <= 400
    && (ms(c.em) === agora || (a && igual(c.em, a.em)))
    && (!tem(c, 'convidados') || (Array.isArray(c.convidados) && c.convidados.length <= 2));
  const cabeNaLista = () => !tem(antes, 'vagas') || tem(antes.confirmados, uid) || !tem(depois.confirmados, uid)
    || (tamanho(depois.confirmados) <= antes.vagas && tamanho(esperaAntes) === 0);
  const statusAlterado = () => org && soEm(mudou, ['status']) && ['aberta', 'encerrada'].includes(depois.status);
  const confirmacaoPropria = () => soEm(mudou, ['confirmados']) && antes.status === 'aberta' && noPrazo
    && tamanho(depois.confirmados) <= 200 && soEm(afetadas(diff(antes.confirmados, depois.confirmados)), [uid])
    && membro && ativa && (!tem(depois.confirmados, uid) || confirmacaoValida(depois.confirmados[uid], antes.confirmados[uid])) && cabeNaLista();
  const filaPropria = () => {
    if (!soEm(mudou, ['espera']) || !depois.espera || !soEm(afetadas(diff(esperaAntes, depois.espera)), [uid])) return false;
    if (!tem(depois.espera, uid)) return true;
    const e = depois.espera[uid];
    return !tem(esperaAntes, uid) && antes.status === 'aberta' && noPrazo && tem(antes, 'vagas') && !tem(antes.confirmados, uid)
      && tamanho(depois.espera) <= 50 && membro && ativa
      && soEm(Object.keys(e), ['nome', 'urlPhoto', 'em']) && typeof e.nome === 'string' && e.nome.length >= 1 && ms(e.em) === agora;
  };
  const vagasAlteradas = () => org && soEm(mudou, ['vagas']) && (!tem(depois, 'vagas') || vagasValidas(depois.vagas));
  const filaArrumada = () => org && soEm(mudou, ['espera']) && !!depois.espera && diff(esperaAntes, depois.espera).added.length === 0;
  const passadoDaFila = () => {
    if (!org || !soEm(mudou, ['confirmados', 'espera']) || !depois.espera) return false;
    const dc = diff(antes.confirmados, depois.confirmados), de = diff(esperaAntes, depois.espera);
    return antes.status === 'aberta' && noPrazo && tem(antes, 'vagas') && tamanho(depois.confirmados) <= antes.vagas
      && dc.added.length === 1 && dc.changed.length === 0 && dc.removed.length === 0 && de.added.length === 0 && de.changed.length === 0
      && soEm(de.removed, dc.added) && soEm(dc.added, de.removed) && dc.added.every((k) => turmaAntes.participantes.includes(k));
  };
  const confirmacaoDeQuemSaiu = () => {
    const dc = diff(antes.confirmados, depois.confirmados);
    return (org || soEm(dc.removed, [uid])) && soEm(mudou, ['confirmados']) && dc.removed.length === 1 && dc.added.length === 0 && dc.changed.length === 0
      && !dc.removed.some((k) => turmaDepois.participantes.includes(k));
  };
  return statusAlterado() || confirmacaoPropria() || filaPropria() || vagasAlteradas() || filaArrumada() || passadoDaFila() || confirmacaoDeQuemSaiu();
}

// ─── Partida ──────────────────────────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
const diaBR = (t) => { const b = new Date(t - 3 * HORA); return `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())}`; };
const TURMA = 't1';
const JOGO = (m) => `turmas/${TURMA}/jogos/${m.diaDoc}`;

/** Visão que a tela usa (como parseJogo do app: vagas válidas, mapas, carimbos em ms). */
const visaoDe = (doc) => (doc ? {
  status: doc.status === 'aberta' ? 'aberta' : 'encerrada',
  vagas: APP.vagasValidas(doc.vagas),
  confirmados: Object.fromEntries(Object.entries(doc.confirmados ?? {}).map(([k, c]) => [k, { ...c, em: ms(c.em) }])),
  espera: Object.fromEntries(Object.entries(doc.espera ?? {}).map(([k, e]) => [k, { nome: e.nome ?? 'Jogador', urlPhoto: e.urlPhoto ?? '', em: ms(e.em), prioridadeEm: ms(e.prioridadeEm) }])),
} : null);

/** Uma gravação de um aparelho (updateDoc): passa pelas regras; aceita, grava e dispara a Cloud Function. */
function gravar(m, uid, mudancas, extra = {}) {
  const antes = m.docs.get(JOGO(m));
  if (!antes) return { ok: false, motivo: 'not-found' };
  const depois = aplicar(antes, mudancas);
  const turmaDepois = extra.turmaDepois ?? m.turma;
  if (!regrasUpdate(uid, antes, depois, m.turma, turmaDepois)) return { ok: false, motivo: 'permission-denied' };
  registrar(m, antes, depois, uid);
  m.docs.set(JOGO(m), depois);
  return { ok: true };
}

/** Conferências de cada gravação aceita (de aparelho ou da função). */
function registrar(m, antes, depois, quem) {
  const dc = diff(antes.confirmados, depois.confirmados);
  if (dc.added.length && APP.vagasValidas(depois.vagas) !== null) {
    exigir(tamanho(depois.confirmados) <= depois.vagas, `${quem} confirmou ${dc.added.join(', ')} e a lista ficou com ${tamanho(depois.confirmados)} para ${depois.vagas} vagas`);
  }
  const subiram = dc.added.filter((k) => depois.confirmados[k].daEspera === true);
  for (const k of subiram) exigir(tem(antes.espera, k), `${k} entrou na lista "vindo da fila" sem estar na fila`);
  if (quem === 'função' && subiram.length) {
    const inicio = Date.parse(`${antes.dia}T${antes.horario}:00-03:00`);
    exigir(relogio.agora < inicio, `a função subiu ${subiram.join(', ')} depois do horário do jogo`);
    exigir(antes.status === 'aberta', `a função subiu ${subiram.join(', ')} com a partida encerrada`);
    exigir(relogio.agora < ms(antes.expiraEm), `a função subiu ${subiram.join(', ')} com a partida vencida`);
    // Ordem: os que subiram são os primeiros da fila do APP entre os que podiam subir (membros, não confirmados).
    const elegiveis = APP.filaOrdenada(visaoDe(antes).espera).map((f) => f.id).filter((id) => m.turma.participantes.includes(id) && !tem(antes.confirmados, id));
    exigir(igual([...subiram].sort(), elegiveis.slice(0, subiram.length).sort()), `a função subiu [${subiram.join(', ')}], mas a fila era [${elegiveis.join(', ')}]`);
  }
  m.pendentes.push({ depois: clonar(depois) }); // onDocumentWritten
}

// ─── Banco para a função (Admin SDK: sem regras) ──────────────────────────────
function dbDaFuncao(m) {
  return {
    doc: (p) => ({ p }),
    runTransaction: async (fn) => {
      const ops = [];
      const tx = {
        get: async (r) => { const d = r.p === `turmas/${TURMA}` ? m.turma : m.docs.get(r.p); return { exists: !!d, data: () => clonar(d) }; },
        update: (r, data) => ops.push([r.p, data]),
      };
      const out = await fn(tx);
      for (const [p, data] of ops) {
        const antes = m.docs.get(p);
        if (!antes) throw Error('NOT_FOUND');
        const depois = aplicar(antes, data);
        registrar(m, antes, depois, 'função');
        m.docs.set(p, depois);
      }
      return out;
    },
  };
}

/** Uma execução da Cloud Function (index.ts: sai cedo pelo planejarPromocao do documento do evento; depois a transação). */
async function rodarFuncao(m, evento) {
  if (!SRV.planejarPromocao(evento.depois, relogio.agora).length) return;
  if (!m.docs.has(JOGO(m))) return;
  await SRV.promoverListaDeEspera(dbDaFuncao(m), TURMA, m.diaDoc, () => relogio.agora);
}

async function sossegar(m) {
  for (let i = 0; m.pendentes.length && i < 200; i++) await rodarFuncao(m, m.pendentes.shift());
  exigir(m.pendentes.length === 0, 'a função não para de se disparar');
}

// ─── Conferências depois que a função sossegou ────────────────────────────────
function conferirSossegado(m) {
  const doc = m.docs.get(JOGO(m));
  if (!doc) return;
  const conf = doc.confirmados ?? {}, esp = doc.espera ?? {};
  for (const k of Object.keys(esp)) {
    exigir(!tem(conf, k), `${k} está na lista e na fila ao mesmo tempo`);
    exigir(m.turma.participantes.includes(k), `${k} não é mais da turma e continua na fila`);
  }
  for (const k of Object.keys(conf)) exigir(m.turma.participantes.includes(k), `${k} não é mais da turma e continua na lista`);
  const inicio = Date.parse(`${doc.dia}T${doc.horario}:00-03:00`);
  const correndo = doc.status === 'aberta' && relogio.agora < inicio && relogio.agora < ms(doc.expiraEm);
  const vagas = APP.vagasValidas(doc.vagas);
  if (correndo && tamanho(esp) > 0) {
    exigir(vagas !== null, `a partida ficou sem limite de vagas e ${Object.keys(esp).join(', ')} continua${tamanho(esp) > 1 ? 'm' : ''} preso${tamanho(esp) > 1 ? 's' : ''} na fila (ninguém sobe, e a tela só mostra "Sair da fila")`);
    exigir(tamanho(conf) >= vagas, `sobram ${vagas - tamanho(conf)} vaga(s) e ${Object.keys(esp).join(', ')} continua na fila`);
  }
  // Com vaga livre e fila vazia, um membro de fora da lista que toca em "Eu vou" (tela atualizada) confirma.
  if (correndo) {
    const v = visaoDe(doc);
    const fora = m.turma.participantes.find((k) => !tem(conf, k) && !tem(esp, k));
    if (fora && APP.acaoAoConfirmar(v) === 'confirmar') {
      const teste = aplicar(doc, { [`confirmados.${fora}`]: { nome: 'X', urlPhoto: '', em: SERVER } });
      exigir(regrasUpdate(fora, doc, teste, m.turma, m.turma), `a tela de ${fora} mostra "Eu vou", mas as regras recusariam a confirmação`);
    }
  }
}

// ─── Aparelhos e ações ────────────────────────────────────────────────────────
const nome = (uid) => `Jogador ${uid}`;
function reler(m, uid) { m.telas[uid] = visaoDe(m.docs.get(JOGO(m))); }
/** Executa uma ação de um aparelho como o hook (executar): se falha, relê; se dá certo, a tela relê depois (cache invalidado). */
function acao(m, uid, mudancas, extra) {
  const r = gravar(m, uid, mudancas, extra);
  reler(m, uid);
  if (!r.ok) m.recusas.push(r.motivo);
  return r;
}

const ACOES = {
  /** O membro toca no botão principal do cartão, com a tela que tem. */
  botao(m, d) {
    const uid = d.pick(m.turma.participantes);
    const tela = m.telas[uid];
    if (!tela || tela.status !== 'aberta') { reler(m, uid); return `${uid} atualiza a tela`; }
    if (tem(tela.confirmados, uid)) { const r = acao(m, uid, { [`confirmados.${uid}`]: APAGAR }); return `${uid} desiste${r.ok ? '' : ` (recusado: ${r.motivo})`}`; }
    if (APP.posicaoNaFila(tela, uid) > 0) { const r = acao(m, uid, { [`espera.${uid}`]: APAGAR }); return `${uid} sai da fila${r.ok ? '' : ` (recusado: ${r.motivo})`}`; }
    if (APP.acaoAoConfirmar(tela) === 'fila') { const r = acao(m, uid, { [`espera.${uid}`]: { nome: nome(uid), urlPhoto: '', em: SERVER } }); return `${uid} entra na fila${r.ok ? '' : ` (recusado: ${r.motivo})`}`; }
    const r = acao(m, uid, { [`confirmados.${uid}`]: { nome: nome(uid), urlPhoto: '', em: SERVER } });
    const lotou = !r.ok && m.telas[uid]?.status === 'aberta' && APP.acaoAoConfirmar(m.telas[uid]) === 'fila';
    return `${uid} toca em "Eu vou"${r.ok ? '' : ` (recusado: ${r.motivo}${lotou ? '; lotou enquanto a tela estava aberta' : ''})`}`;
  },
  convidados(m, d) {
    const uid = d.pick(Object.keys(m.docs.get(JOGO(m))?.confirmados ?? {}));
    if (!uid || !m.turma.participantes.includes(uid)) return null;
    const r = acao(m, uid, { [`confirmados.${uid}.convidados`]: d.chance(0.7) ? ['Amigo'] : APAGAR });
    return `${uid} muda os convidados${r.ok ? '' : ` (recusado: ${r.motivo})`}`;
  },
  atualizar(m, d) { const uid = d.pick(m.turma.participantes); reler(m, uid); return null; },
  vagas(m, d) {
    const v = d.chance(0.15) ? null : d.int(2, Math.max(2, Math.ceil(m.membros.length * 0.7)));
    const r = acao(m, 'org', { vagas: v === null ? APAGAR : v });
    return `organizador muda as vagas para ${v ?? 'sem limite'}${r.ok ? '' : ` (recusado: ${r.motivo})`}`;
  },
  arrumarFila(m, d) {
    reler(m, 'org');
    const fila = APP.filaOrdenada(m.telas.org?.espera ?? {});
    const alvo = d.pick(fila)?.id;
    if (!alvo) return null;
    const tipo = d.pick(['tirar', 'primeiro', 'passar', 'passar']);
    const mud = tipo === 'tirar' ? { [`espera.${alvo}`]: APAGAR }
      : tipo === 'primeiro' ? { [`espera.${alvo}.prioridadeEm`]: SERVER }
        : { [`confirmados.${alvo}`]: { nome: nome(alvo), urlPhoto: '', em: SERVER, daEspera: true }, [`espera.${alvo}`]: APAGAR };
    if (d.chance(0.3)) relogio.agora += d.int(1, 3) * MIN; // a tela do organizador fica velha um pouco (a função pode ter andado)
    const r = acao(m, 'org', mud);
    return `organizador ${tipo === 'tirar' ? 'tira' : tipo === 'primeiro' ? 'coloca em 1º' : 'passa para a lista'} ${alvo}${r.ok ? '' : ` (recusado: ${r.motivo})`}`;
  },
  status(m, d) {
    const doc = m.docs.get(JOGO(m));
    if (!doc) return null;
    const novo = doc.status === 'aberta' ? 'encerrada' : 'aberta';
    const r = acao(m, 'org', { status: novo });
    return `organizador ${novo === 'aberta' ? 'reabre' : 'encerra'} a partida${r.ok ? '' : ` (recusado: ${r.motivo})`}`;
  },
  cancelar(m, d) {
    if (!m.docs.has(JOGO(m))) return ACOES.abrir(m, d);
    if (!d.chance(0.3)) return null;
    m.docs.delete(JOGO(m));
    return 'organizador cancela a partida';
  },
  abrir(m, d) {
    if (m.docs.has(JOGO(m))) return null;
    if (relogio.agora > m.inicio + HORA) return null; // prazo de abrir: horário + 1 h
    const vagas = d.chance(0.85) ? d.int(2, Math.max(2, Math.ceil(m.membros.length * 0.6))) : null;
    const doc = { dia: m.dia, horario: m.horario, local: '', status: 'aberta', criadoPor: 'org', criadoEm: carimbo(relogio.agora), expiraEm: carimbo(Math.max(m.inicio + HORA, relogio.agora + HORA)), confirmados: {} };
    if (vagas !== null) Object.assign(doc, { vagas, espera: {} });
    m.docs.set(JOGO(m), doc);
    for (const uid of m.turma.participantes) if (d.chance(0.5)) reler(m, uid);
    return `organizador abre a partida (${vagas ?? 'sem limite'} vagas)`;
  },
  sair(m, d) {
    const uid = d.pick(m.turma.participantes.filter((x) => x !== 'org'));
    if (!uid) return null;
    const removido = d.chance(0.4);
    // Mesma transação: a turma perde o membro e a partida do dia perde a confirmação OU a entrada da fila (limpezaDaSaida).
    const turmaDepois = { ...m.turma, participantes: m.turma.participantes.filter((x) => x !== uid) };
    const doc = m.docs.get(JOGO(m));
    const campo = APP.limpezaDaSaida(doc, uid);
    if (campo) {
      const r = gravar(m, removido ? 'org' : uid, { [campo]: APAGAR }, { turmaDepois });
      exigir(r.ok, `${removido ? 'o organizador removeu' : ''} ${uid} ${removido ? '' : 'saiu'}: as regras recusaram limpar ${campo}, e a saída inteira falharia`);
    }
    m.turma = turmaDepois;
    delete m.telas[uid];
    return `${uid} ${removido ? 'é removido da turma' : 'sai da turma'}${campo ? ` (apaga ${campo.split('.')[0]})` : ''}`;
  },
  voltar(m, d) {
    const uid = d.pick(m.membros.filter((x) => !m.turma.participantes.includes(x)));
    if (!uid) return null;
    m.turma = { ...m.turma, participantes: [...m.turma.participantes, uid] };
    reler(m, uid);
    return `${uid} volta para a turma`;
  },
  async funcao(m, d) {
    if (!m.pendentes.length) return null;
    const i = d.int(0, m.pendentes.length - 1);
    const ev = d.chance(0.15) ? m.pendentes[i] : m.pendentes.splice(i, 1)[0]; // às vezes repetida
    await rodarFuncao(m, ev);
    return 'a função roda';
  },
  tempo(m, d) {
    const salto = d.pick([d.int(1, 10) * MIN, d.int(10, 90) * MIN, d.int(1, 6) * HORA]);
    relogio.agora += salto;
    return `passam ${Math.round(salto / MIN)} min${relogio.agora >= m.inicio ? ' (já passou do horário)' : ''}`;
  },
};
const PESOS = { botao: 40, convidados: 3, atualizar: 8, vagas: 6, arrumarFila: 18, status: 3, cancelar: 1, sair: 3, voltar: 2, funcao: 14, tempo: 4 };
const SORTEIO = Object.entries(PESOS).flatMap(([a, p]) => Array(p).fill(a));

// ─── Uma partida ──────────────────────────────────────────────────────────────
function gerarPassos(semente) {
  const d = dado(mulberry32(semente ^ 0x5bd1e995));
  return Array.from({ length: d.int(20, 110) }, () => ({ acao: d.pick(SORTEIO), s: d.int(1, 2 ** 31 - 1), sossega: d.chance(0.35) }));
}

async function jogar(semente, passos, log = []) {
  const d0 = dado(mulberry32(semente ^ 0x77));
  const horario = `${pad(d0.int(7, 22))}:${pad(d0.pick([0, 15, 30, 45]))}`;
  const dia = `2026-12-${pad(d0.int(10, 20))}`;
  const inicio = Date.parse(`${dia}T${horario}:00-03:00`);
  relogio.agora = inicio - d0.int(10, 23 * 60) * MIN;
  const membros = ['org', ...Array.from({ length: d0.int(3, 14) }, (_, i) => `m${i + 1}`)];
  const m = { dia, diaDoc: dia.replace(/-/g, ''), horario, inicio, membros, turma: { creatorId: 'org', participantes: [...membros], status: 'ativa' }, docs: new Map(), telas: {}, pendentes: [], recusas: [] };
  log.push(`turma com ${membros.length} membros; jogo ${dia} às ${horario}`);
  log.push(ACOES.abrir(m, d0));
  for (let n = 0; n < passos.length; n++) {
    const d = dado(mulberry32(passos[n].s));
    relogio.agora += d.int(0, 4) * MIN;
    try {
      const descricao = await ACOES[passos[n].acao](m, d);
      if (descricao) log.push(`${n}: ${descricao}`);
      if (passos[n].sossega || n === passos.length - 1) { await sossegar(m); conferirSossegado(m); }
    } catch (err) {
      throw Object.assign(err instanceof Falha ? err : new Falha(`${passos[n].acao} deu erro: ${err.stack ?? err}`), { passo: n, log });
    }
  }
}

const resumo = new Map();
const contar = (log) => {
  if (!process.env.SIMULACAO_RESUMO) return;
  for (const l of log) for (const [rotulo, re] of [['eu vou', /"Eu vou"$/], ['eu vou recusado', /"Eu vou" \(recusado/], ['eu vou recusado porque lotou', /lotou enquanto/], ['entra na fila', /entra na fila$/], ['fila recusada', /entra na fila \(recusado/], ['desiste', /desiste$/], ['sai da fila', /sai da fila$/], ['muda vagas', /muda as vagas/], ['sem limite', /sem limite$/], ['tira da fila', /organizador tira/], ['coloca em 1º', /coloca em 1º/], ['passa para a lista', /passa para a lista [a-z0-9]+$/], ['passar recusado', /passa para a lista .*recusado/], ['encerra/reabre', /encerra|reabre/], ['cancela', /cancela/], ['sai/removido', /sai da turma|removido/], ['volta', /volta para/], ['função', /função roda/], ['passou do horário', /já passou/]]) if (re.test(l)) resumo.set(rotulo, (resumo.get(rotulo) ?? 0) + 1);
};
const tentar = async (semente, passos) => { const log = []; try { await jogar(semente, passos, log); return null; } catch (err) { return err; } finally { contar(log); } };

async function reduzir(semente, passos, erro) {
  const assinatura = (e) => String(e.message).replace(/m[0-9]+|[0-9]+/g, '#').slice(0, 50);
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

test(`simulação: ${PARTIDAS} partidas do dia com lista de espera (semente ${SEMENTE})`, { timeout: 30 * 60_000, skip: APP ? false : 'o app (../tugyn) não está neste computador' }, async () => {
  const gerador = mulberry32(SEMENTE);
  const falhas = [];
  for (let i = 0; i < PARTIDAS && falhas.length < 4; i++) {
    const semente = Math.floor(gerador() * 2 ** 31);
    const passos = gerarPassos(semente);
    const erro = await tentar(semente, passos);
    if (!erro) continue;
    if (!(erro instanceof Falha)) throw erro;
    const menor = await reduzir(semente, passos, erro);
    falhas.push([
      `✗ ${menor.erro.message}`,
      `  partida: semente ${semente}; menor sequência (${menor.passos.length} de ${passos.length} passos):`,
      ...(menor.erro.log ?? []).map((l) => '    ' + l),
      `  repetir: SIMULACAO_SEMENTE=${SEMENTE} SIMULACAO_PARTIDAS=${i + 1}`,
    ].join('\n'));
  }
  if (process.env.SIMULACAO_RESUMO) console.log([...resumo].map(([k, v]) => `${k}: ${v}`).join(' · '));
  assert.equal(falhas.length, 0, '\n' + falhas.join('\n\n'));
});

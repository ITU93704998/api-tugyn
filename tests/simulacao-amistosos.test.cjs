// ROBÔ DE SIMULAÇÃO DOS AMISTOSOS ENTRE TIMES (servidor: amistosos.ts + amistososResultado.ts, pela rota /api/desafios)
// ======================================================================================================================
// Simula alguns times (cada um com dono, às vezes capitão, e jogadores) marcando amistosos entre si durante semanas: o dono
// convida (às vezes cedo demais, longe demais, o próprio time, um time que pausou convites ou com bloqueio entre os donos);
// o time da vez aceita, recusa ou sugere outra data (vai e vem); qualquer um desmarca; depois do horário o dono ou o
// capitão informa o placar, o outro confirma, não concorda mandando outro placar ou deixa o prazo correr; sem acordo
// segura o par por 30 dias; quem fez os gols é marcado e corrigido; jogadores saem do elenco; alguém abre os jogos
// (apuração dos prazos); um dono apaga o time e cria outro no mesmo lugar; pessoas erradas tentam agir (jogador comum,
// dono do outro time, time errado). Cada pedido passa pelo parse e pela execução DE VERDADE do servidor, num Firestore
// em memória com o relógio controlado.
//
// O robô mantém uma "sombra": um modelo próprio de cada amistoso (status com os prazos, de quem é a vez, sugestões,
// placar proposto, resultado). Para cada pedido, ele decide sozinho se o servidor deveria aceitar ou recusar e confere.
// Depois de cada passo confere também que:
//   - as duas cópias do amistoso (uma em cada time) dizem a mesma coisa;
//   - a situação de cada amistoso (com os prazos) é a da sombra, e um resultado nunca muda depois de valer;
//   - o retrospecto de cada time (jogos, V/E/D, gols) é a soma dos jogos finalizados dele, e a "forma" (últimos 5) bate;
//   - os gols de cada jogador no resumo são a soma do que foi marcado, e nunca passam do placar do time;
//   - nunca há dois amistosos em andamento entre o mesmo par, nem mais de 10 convites esperando resposta de um time;
//   - cada ação aceita deixa o aviso para o dono do outro time.
//
// Rodar:
//   npm test                                       → ~60 temporadas (semente nova a cada vez)
//   SIMULACAO_TEMPORADAS=2000 node --test tests/simulacao-amistosos.test.cjs   → modo longo
//   SIMULACAO_SEMENTE=123 ...                      → repete exatamente a mesma bateria
//   SIMULACAO_RESUMO=1                             → mostra quantas vezes cada situação aconteceu
//   SIMULACAO_TUDO=1                               → passa também pelos problemas já conhecidos (ver CONHECIDOS)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));

const TEMPORADAS = Number(process.env.SIMULACAO_TEMPORADAS) || 60;
const SEMENTE = process.env.SIMULACAO_SEMENTE ? Number(process.env.SIMULACAO_SEMENTE) : (Date.now() % 1e9);
const MIN = 60_000;
const HORA = 60 * MIN;
const DIA = 24 * HORA;

// PROBLEMAS JÁ ENCONTRADOS PELO ROBÔ E AINDA SEM CORREÇÃO: o robô evita o caminho até corrigir. Ao corrigir, APAGUE a
// linha. SIMULACAO_TUDO=1 passa por todos.
const CONHECIDOS = new Set(process.env.SIMULACAO_TUDO ? [] : []);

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

// ─── Relógio, Timestamp e FieldValue falsos ───────────────────────────────────
const relogio = { agora: 0, rnd: Math.random };
class DataFalsa extends Date {
  constructor(...a) { super(...(a.length ? a : [relogio.agora])); }
  static now() { return relogio.agora; }
}
class Timestamp {
  constructor(ms) { this.ms = ms; }
  toMillis() { return this.ms; }
  static fromMillis(ms) { return new Timestamp(ms); }
  static now() { return new Timestamp(relogio.agora); }
}
const SV = { sv: 'serverTimestamp' };
const DEL = { sv: 'delete' };
const FieldValue = {
  serverTimestamp: () => SV,
  delete: () => DEL,
  increment: (n) => ({ sv: 'inc', n }),
  arrayUnion: (...x) => ({ sv: 'union', x }),
};

// ─── Módulos do servidor ──────────────────────────────────────────────────────
const transpilar = (arquivo) => ts.transpileModule(fs.readFileSync(arquivo, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
function load(arquivo, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(transpilar(arquivo), { exports: module.exports, module, require: (name) => { if (!(name in dependencies)) throw Error('Dependência inesperada ' + name); return dependencies[name]; }, Date: DataFalsa, Math, JSON, Number, String, Object, Array, Set, Map, Promise, Error, console: { log() {}, error() {}, warn() {} } });
  return module.exports;
}
const lib = (f) => path.join(root, 'api/_lib', f);
const fa = { FieldValue, Timestamp, FieldPath: { documentId: () => '__id__' } };
const RES = load(lib('amistososResultado.ts'), { 'firebase-admin/firestore': fa });
const MOD = load(lib('modalidadesTime.ts'), {});
const semUso = () => { throw Error('não usado no robô'); };
const A = load(lib('amistosos.ts'), {
  'node:crypto': { randomInt: (max) => Math.floor(relogio.rnd() * max) },
  'firebase-admin/firestore': fa,
  './amistososResultado': RES,
  './push': { DEDUPE_MS: 60_000 },
  './pushEnvio': { COLECAO_AVISOS: 'avisos', avisoPendente: (aviso, t) => ({ para: aviso.recipientUids, evento: aviso.evento, em: t }), enviarAviso: async () => ({}) },
  './timeLink': { isValidLinkId: () => false, timeDoDocumento: () => null },
  './mercadoBola': { ehAcaoDoMercado: () => false, executarMercado: semUso, parseMercado: semUso },
  './explorarTimes': { agendaDoTime: () => null, definirAgenda: semUso, definirRecebeAmistosos: semUso, definirVitrine: semUso, explorarTimes: semUso, indexarNome: semUso, parseAgenda: semUso, parseExplorar: semUso, parseIndexar: semUso, parseRecebeAmistosos: semUso, parseVitrine: semUso },
  './modalidadesTime': MOD,
});

class Falha extends Error {}
const exigir = (cond, msg) => { if (!cond) throw new Falha(msg); };

// ─── Firestore em memória ─────────────────────────────────────────────────────
const ehMapa = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Timestamp) && !v.sv;
const clonar = (v) => (Array.isArray(v) ? v.map(clonar) : ehMapa(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonar(x)])) : v);
const campo = (o, c) => c.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
/** Valor gravado: resolve os sentinelas (hora do servidor, incremento, arrayUnion) sobre o valor anterior. */
function resolver(novo, antigo) {
  if (novo === SV) return new Timestamp(relogio.agora);
  if (novo && novo.sv === 'inc') return (typeof antigo === 'number' ? antigo : 0) + novo.n;
  if (novo && novo.sv === 'union') return [...new Set([...(Array.isArray(antigo) ? antigo : []), ...novo.x])];
  if (ehMapa(novo)) return Object.fromEntries(Object.entries(novo).map(([k, v]) => [k, resolver(v, undefined)]));
  return clonar(novo);
}
function mesclar(base, novo) { // set com merge: mapas são mesclados campo a campo
  const out = ehMapa(base) ? clonar(base) : {};
  for (const [k, v] of Object.entries(novo)) {
    if (v === DEL) delete out[k];
    else if (ehMapa(v)) out[k] = mesclar(out[k], v);
    else out[k] = resolver(v, out[k]);
  }
  return out;
}
function criarDb(docs, gerarId) {
  const snap = (p) => {
    const d = docs.get(p);
    return { exists: !!d, id: p.split('/').pop(), ref: ref(p), data: () => (d ? clonar(d) : undefined), get: (c) => campo(d, c) };
  };
  const ref = (p) => ({ p, id: p.split('/').pop(), get: async () => snap(p), delete: async () => { docs.delete(p); } });
  const consulta = (col, filtros = [], ordem = null, lim = Infinity) => ({
    col, where: (c, op, v) => consulta(col, [...filtros, [c, op, v]], ordem, lim),
    orderBy: (c, dir = 'asc') => consulta(col, filtros, [c, dir], lim),
    limit: (n) => consulta(col, filtros, ordem, n),
    doc: () => ref(`${col}/${gerarId()}`),
    get: async () => {
      let lista = [...docs.keys()].filter((k) => k.startsWith(col + '/') && !k.slice(col.length + 1).includes('/'));
      lista = lista.filter((k) => filtros.every(([c, op, v]) => { const x = campo(docs.get(k), c); return op === '==' ? x === v : op === 'in' ? v.includes(x) : true; }));
      if (ordem) {
        const [c, dir] = ordem;
        lista = lista.filter((k) => campo(docs.get(k), c) !== undefined);
        const val = (k) => { const x = campo(docs.get(k), c); return x instanceof Timestamp ? x.ms : x; };
        lista.sort((a, b) => (val(a) - val(b)) * (dir === 'desc' ? -1 : 1));
      }
      const out = lista.slice(0, lim).map(snap);
      return { docs: out, empty: !out.length, size: out.length };
    },
  });
  const aplicar = (ops) => {
    for (const [op, p, data, opts] of ops) {
      if (op === 'create') { if (docs.has(p)) throw Error('ALREADY_EXISTS ' + p); docs.set(p, mesclar({}, data)); }
      else if (op === 'update') {
        if (!docs.has(p)) throw Error('NOT_FOUND ' + p);
        const d = clonar(docs.get(p));
        for (const [k, v] of Object.entries(data)) {
          const partes = k.split('.');
          let o = d;
          for (const x of partes.slice(0, -1)) o = o[x] = ehMapa(o[x]) ? o[x] : {};
          const u = partes[partes.length - 1];
          if (v === DEL) delete o[u]; else o[u] = resolver(v, o[u]);
        }
        docs.set(p, d);
      } else if (op === 'set') docs.set(p, opts?.merge ? mesclar(docs.get(p), data) : mesclar({}, data));
      else if (op === 'delete') docs.delete(p);
    }
  };
  const escritor = (ops) => ({
    create: (r, d) => ops.push(['create', r.p, d]), update: (r, d) => ops.push(['update', r.p, d]),
    set: (r, d, o) => ops.push(['set', r.p, d, o]), delete: (r) => ops.push(['delete', r.p]),
  });
  return {
    doc: ref,
    collection: (c) => consulta(c),
    batch: () => { const ops = []; return { ...escritor(ops), commit: async () => aplicar(ops) }; },
    recursiveDelete: async (r) => { for (const k of [...docs.keys()]) if (k === r.p || k.startsWith(r.p + '/')) docs.delete(k); },
    runTransaction: async (fn) => {
      const ops = [];
      const tx = { ...escritor(ops), getAll: async (...refs) => refs.map((r) => snap(r.p)), get: async (r) => (r.col !== undefined ? r.get() : snap(r.p)) };
      const out = await fn(tx);
      aplicar(ops);
      return out;
    },
  };
}

// ─── Utilidades ───────────────────────────────────────────────────────────────
const ms = (v) => (v instanceof Timestamp ? v.ms : 0);
const pad = (n) => String(n).padStart(2, '0');
const dataHora = (t) => { const b = new Date(t - 3 * HORA); return { data: `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())}`, hora: `${pad(b.getUTCHours())}:${pad(b.getUTCMinutes())}` }; };
const tem = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

// ─── Sombra: o modelo próprio de cada amistoso ────────────────────────────────
const PRAZO_PLACAR = 12 * HORA, FINALIZAR = 3 * DIA, ESPERA_SEM_ACORDO = 30 * DIA, ARTILHEIROS = 7 * DIA;
const prazoResposta = (desde, quando) => { const l = Math.min(desde + 48 * HORA, quando - 2 * HORA); return l < desde + 30 * MIN ? quando : l; };
/** Situação de um amistoso da sombra agora (com os prazos). */
function situacao(s, agora) {
  if (s.status === 'placar' && s.proposta.vence <= agora) return { status: 'finalizado', resultado: { golsDe: s.proposta.gd, golsPara: s.proposta.gp } };
  if (s.status === 'aceito' && s.quando + FINALIZAR <= agora) return { status: 'sem_placar' };
  if (s.status === 'pendente' && (s.quando <= agora || s.respostaAte <= agora)) return { status: 'pendente', vencido: true };
  return { status: s.status, resultado: s.resultado };
}
/** Grava na sombra o que os prazos decidiram (quando o servidor passa pelo amistoso). */
function materializar(s, agora) {
  const e = situacao(s, agora);
  if (e.status === 'finalizado' && s.status !== 'finalizado') { s.status = 'finalizado'; s.resultado = e.resultado; s.finalizadoEm = agora; }
  else if (e.status === 'sem_placar') s.status = 'sem_placar';
}
const emAndamento = (s, agora) => { const e = situacao(s, agora); return !s.encerrado && (e.status === 'aceito' || e.status === 'placar' || (e.status === 'pendente' && !e.vencido)); };

// ─── Temporada ────────────────────────────────────────────────────────────────
const timeId = (dono) => `${dono}_1`;
const timeDoc = (m, tid) => m.docs.get(`times/${tid}`);
const copia = (m, tid, id) => m.docs.get(`times/${tid}/amistosos/${id}`);
const dono = (m, tid) => timeDoc(m, tid)?.donoId;
const cuida = (m, tid, uid) => { const t = timeDoc(m, tid); return !!t && (t.donoId === uid || (t.membros.includes(uid) && t.camisas?.[uid]?.capitao === true)); };
const bloqueado = (m, a, b) => m.docs.has(`users/${a}/blocked/${b}`) || m.docs.has(`users/${b}/blocked/${a}`);
const MODS = ['campo', 'society', 'futsal'];

function novoTime(m, d, donoUid) {
  const tid = timeId(donoUid);
  const n = m.seqTime = (m.seqTime ?? 0) + 1;
  const cap = d.chance(0.5) ? `${donoUid}c` : null;
  const jogadores = [donoUid, ...(cap ? [cap] : []), `${donoUid}j1`, `${donoUid}j2`, `${donoUid}j3`];
  const principal = d.pick(MODS);
  m.docs.set(`times/${tid}`, {
    donoId: donoUid, nome: `Time ${donoUid}${n > m.donos.length ? ` ${n}` : ''}`, sigla: 'TIM', cor: '#FE7552', modalidade: principal,
    modalidades: d.chance(0.75) ? [principal, 'society'] : [principal], membros: jogadores,
    camisas: cap ? { [cap]: { capitao: true } } : {}, jogadores: Object.fromEntries(jogadores.map((u) => [u, { nome: `Jogador ${u}` }])),
  });
  m.geracao[tid] = (m.geracao[tid] ?? 0) + 1;
  return tid;
}

/** O que a sombra espera de cada pedido: null = deve aceitar; texto = por que deve recusar. */
function esperado(m, uid, pedido) {
  const agora = relogio.agora;
  const meu = timeDoc(m, pedido.timeId);
  const s = pedido.amistosoId ? m.sombra.get(pedido.amistosoId) : null;
  const daCopia = s && !s.encerrado && (s.de === pedido.timeId || s.para === pedido.timeId) && copia(m, pedido.timeId, pedido.amistosoId);
  const outroId = s ? (s.de === pedido.timeId ? s.para : s.de) : null;
  switch (pedido.action) {
    case 'amistoso_propor': {
      const adv = timeDoc(m, pedido.adversarioId);
      const quando = pedido.quando;
      if (!meu || meu.donoId !== uid) return 'não é o dono';
      if (!adv) return 'adversário não existe';
      if (pedido.adversarioId === pedido.timeId) return 'mesmo time';
      if (adv.donoId === uid) return 'mesmo dono';
      if (adv.semAmistosos) return 'adversário pausou convites';
      if (!MOD.modalidadesEmComum(meu, adv).length) return 'sem modalidade em comum';
      if (bloqueado(m, uid, adv.donoId)) return 'bloqueio';
      if (quando < agora + 30 * MIN) return 'cedo';
      if (quando > agora + 120 * DIA) return 'longe';
      const doPar = [...m.sombra.values()].filter((x) => !x.encerrado && ((x.de === pedido.timeId && x.para === pedido.adversarioId) || (x.para === pedido.timeId && x.de === pedido.adversarioId)));
      if (doPar.some((x) => x.status === 'sem_acordo' && x.semAcordoEm + ESPERA_SEM_ACORDO > agora)) return 'sem acordo há menos de 30 dias';
      if (doPar.some((x) => emAndamento(x, agora))) return 'já há amistoso em andamento';
      const abertos = [...m.sombra.values()].filter((x) => !x.encerrado && x.de === pedido.timeId && emAndamento(x, agora) && x.status === 'pendente').length;
      if (abertos >= 10) return '10 convites esperando';
      return null;
    }
    case 'amistoso_responder':
    case 'amistoso_sugerir': {
      if (!meu || meu.donoId !== uid) return 'não é o dono';
      if (!daCopia) return 'amistoso não é do time';
      if (s.status !== 'pendente') return 'já respondido';
      if (s.quando <= agora) return 'horário passou';
      if (s.respostaAte <= agora) return 'prazo de resposta venceu';
      if (s.vez !== pedido.timeId) return 'não é a vez';
      if (pedido.action === 'amistoso_responder') return null;
      if (s.sugestoes >= 3) return '3 sugestões';
      if (pedido.quando < agora + 30 * MIN) return 'cedo';
      if (pedido.quando > agora + 120 * DIA) return 'longe';
      if (pedido.quando === s.quando) return 'mesma data';
      if (bloqueado(m, uid, dono(m, outroId))) return 'bloqueio';
      return null;
    }
    case 'amistoso_cancelar':
      if (!meu || meu.donoId !== uid) return 'não é o dono';
      if (!daCopia) return 'amistoso não é do time';
      if (s.status !== 'pendente' && s.status !== 'aceito') return 'fechado';
      if (s.quando <= agora) return 'horário passou';
      if (s.status === 'pendente' && s.respostaAte <= agora) return 'convite vencido';
      return null;
    case 'amistoso_placar': {
      if (!cuida(m, pedido.timeId, uid)) return 'não cuida do placar';
      if (!daCopia) return 'amistoso não é do time';
      const e = situacao(s, agora);
      if (e.status === 'aceito') return s.quando > agora ? 'antes do horário' : null;
      if (e.status === 'placar') return s.proposta.por === pedido.timeId ? 'já informou' : s.proposta.rodada === 2 ? '2ª rodada' : null;
      return `situação ${e.status}`;
    }
    case 'amistoso_confirmar':
    case 'amistoso_recusar_placar': {
      if (!cuida(m, pedido.timeId, uid)) return 'não cuida do placar';
      if (!daCopia) return 'amistoso não é do time';
      const e = situacao(s, agora);
      if (e.status !== 'placar') return `situação ${e.status}`;
      if (s.proposta.por === pedido.timeId) return 'é o próprio placar';
      if (pedido.action === 'amistoso_recusar_placar' && s.proposta.rodada !== 2) return '1ª rodada (manda outro placar)';
      return null;
    }
    case 'amistoso_artilheiros': {
      if (!cuida(m, pedido.timeId, uid)) return 'não cuida do placar';
      if (!daCopia) return 'amistoso não é do time';
      const guardado = copia(m, pedido.timeId, pedido.amistosoId);
      if (guardado.status !== 'finalizado') return 'ainda não finalizado (no documento)';
      if (ms(guardado.finalizadoEm) + ARTILHEIROS < agora) return 'prazo de 7 dias';
      const ja = Object.keys(guardado.artilheiros ?? {});
      if (Object.keys(pedido.gols).some((u) => !meu.membros.includes(u) && !ja.includes(u))) return 'jogador fora do elenco';
      const doTime = s.de === pedido.timeId ? s.resultado.golsDe : s.resultado.golsPara;
      if (Object.values(pedido.gols).reduce((a, b) => a + b, 0) > doTime) return 'soma passa do placar';
      return null;
    }
    case 'amistoso_apurar':
      return meu && meu.membros.includes(uid) ? null : 'não é do time';
    default:
      return null;
  }
}

/** Atualiza a sombra depois de um pedido aceito (e com os prazos, depois de qualquer pedido que passe pelo amistoso). */
function atualizarSombra(m, uid, pedido, r) {
  const agora = relogio.agora;
  const s = pedido.amistosoId ? m.sombra.get(pedido.amistosoId) : null;
  const passaPeloResultado = ['amistoso_placar', 'amistoso_confirmar', 'amistoso_recusar_placar'].includes(pedido.action);
  if (s && passaPeloResultado && copia(m, pedido.timeId, pedido.amistosoId)) materializar(s, agora);
  if (pedido.action === 'amistoso_apurar' && r.ok) for (const x of m.sombra.values()) if (!x.encerrado && (x.de === pedido.timeId || x.para === pedido.timeId)) materializar(x, agora);
  if (!r.ok) return;
  switch (pedido.action) {
    case 'amistoso_propor':
      m.sombra.set(r.body.amistosoId, { id: r.body.amistosoId, de: pedido.timeId, para: pedido.adversarioId, status: 'pendente', quando: pedido.quando, respostaAte: prazoResposta(agora, pedido.quando), vez: pedido.adversarioId, sugestoes: 0, artilheiros: {} });
      break;
    case 'amistoso_responder': s.status = pedido.aceitar ? 'aceito' : 'recusado'; break;
    case 'amistoso_sugerir': Object.assign(s, { quando: pedido.quando, respostaAte: prazoResposta(agora, pedido.quando), vez: s.de === pedido.timeId ? s.para : s.de, sugestoes: s.sugestoes + 1 }); break;
    case 'amistoso_cancelar': s.status = 'cancelado'; break;
    case 'amistoso_placar': {
      const rodada = s.status === 'placar' ? 2 : 1;
      const [gd, gp] = s.de === pedido.timeId ? [pedido.golsMeu, pedido.golsOutro] : [pedido.golsOutro, pedido.golsMeu];
      s.status = 'placar'; s.proposta = { por: pedido.timeId, gd, gp, rodada, vence: agora + PRAZO_PLACAR };
      break;
    }
    case 'amistoso_confirmar': s.status = 'finalizado'; s.resultado = { golsDe: s.proposta.gd, golsPara: s.proposta.gp }; s.finalizadoEm = agora; break;
    case 'amistoso_recusar_placar': s.status = 'sem_acordo'; s.semAcordoEm = agora; break;
    case 'amistoso_artilheiros': s.artilheiros[pedido.timeId] = { ...pedido.gols }; break;
    default: break;
  }
}

const AVISA = { amistoso_propor: 1, amistoso_responder: 1, amistoso_sugerir: 1, amistoso_cancelar: 1, amistoso_placar: 1, amistoso_confirmar: 1, amistoso_recusar_placar: 1 };

/** Um pedido do app: parse + execução do servidor; confere com a sombra. */
async function pedir(m, uid, corpo, extra = {}) {
  const parse = A.parseAmistosoBody(corpo);
  if (!parse.ok) return { ok: false, code: 'parse', error: parse.error };
  const pedido = { ...parse.value, ...extra };
  const motivo = esperado(m, uid, pedido);
  const avisosAntes = new Set([...m.docs.keys()].filter((k) => k.startsWith('avisos/')).map((k) => k + JSON.stringify(m.docs.get(k).em)));
  const r = await A.executarAmistoso(m.db, uid, parse.value);
  if (motivo === null) exigir(r.ok, `${pedido.action} de ${uid} pelo ${pedido.timeId}: devia ser aceito, mas o servidor recusou (${r.code}: ${r.error})`);
  else exigir(!r.ok, `${pedido.action} de ${uid} pelo ${pedido.timeId}: devia ser recusado (${motivo}), mas o servidor aceitou`);
  if (r.ok && AVISA[pedido.action]) {
    const novos = [...m.docs.keys()].filter((k) => k.startsWith('avisos/') && !avisosAntes.has(k + JSON.stringify(m.docs.get(k).em)));
    const s = m.sombra.get(pedido.amistosoId) ?? { de: pedido.timeId, para: pedido.adversarioId };
    const outro = s.de === pedido.timeId ? s.para : s.de;
    exigir(novos.some((k) => m.docs.get(k).para.includes(dono(m, outro))), `${pedido.action} aceito sem deixar aviso para o dono do ${outro}`);
  }
  atualizarSombra(m, uid, pedido, r);
  return r;
}

// ─── Conferências ─────────────────────────────────────────────────────────────
const letra = (pro, contra) => (pro > contra ? 'V' : pro === contra ? 'E' : 'D');
function conferir(m) {
  const agora = relogio.agora;
  const CAMPOS = ['status', 'vez', 'sugestoes'];
  for (const s of m.sombra.values()) {
    if (s.encerrado) continue;
    const cd = copia(m, s.de, s.id), cp = copia(m, s.para, s.id);
    exigir(cd && cp, `${s.id}: falta a cópia de um dos times`);
    for (const c of CAMPOS) exigir(JSON.stringify(cd[c]) === JSON.stringify(cp[c]), `${s.id}: as cópias discordam em ${c} (${JSON.stringify(cd[c])} x ${JSON.stringify(cp[c])})`);
    for (const c of ['quando', 'respostaAte', 'finalizadoEm']) exigir(ms(cd[c]) === ms(cp[c]), `${s.id}: as cópias discordam em ${c}`);
    exigir(JSON.stringify(cd.resultado ?? null) === JSON.stringify(cp.resultado ?? null) && JSON.stringify(cd.proposta?.golsDe) === JSON.stringify(cp.proposta?.golsDe), `${s.id}: as cópias discordam no placar`);
    const doc = RES.efetivo(cd, agora), sombra = situacao(s, agora);
    exigir(doc.status === sombra.status, `${s.id}: o servidor diz "${doc.status}", a sombra diz "${sombra.status}"`);
    if (sombra.status === 'finalizado') {
      const res = doc.resultado ?? cd.resultado;
      exigir(res && res.golsDe === sombra.resultado.golsDe && res.golsPara === sombra.resultado.golsPara, `${s.id}: resultado ${JSON.stringify(res)}, a sombra diz ${JSON.stringify(sombra.resultado)}`);
    }
    exigir(ms(cd.quando) === s.quando && (cd.status !== 'pendente' || ms(cd.respostaAte) === s.respostaAte), `${s.id}: data ou prazo de resposta diferente da sombra`);
  }
  // Retrospecto, forma e artilheiros de cada time (a partir das cópias finalizadas do próprio time).
  for (const dn of m.donos) {
    const tid = timeId(dn);
    const t = timeDoc(m, tid);
    if (!t) continue;
    const fins = [...m.docs.entries()].filter(([k, v]) => k.startsWith(`times/${tid}/amistosos/`) && v.status === 'finalizado');
    const soma = { jogos: 0, vitorias: 0, empates: 0, derrotas: 0, golsPro: 0, golsContra: 0 };
    const gols = {};
    for (const [, a] of fins) {
      const souDe = a.de.timeId === tid;
      const pro = souDe ? a.resultado.golsDe : a.resultado.golsPara, contra = souDe ? a.resultado.golsPara : a.resultado.golsDe;
      const l = letra(pro, contra);
      Object.assign(soma, { jogos: soma.jogos + 1, vitorias: soma.vitorias + (l === 'V'), empates: soma.empates + (l === 'E'), derrotas: soma.derrotas + (l === 'D'), golsPro: soma.golsPro + pro, golsContra: soma.golsContra + contra });
      const marcados = Object.values(a.artilheiros ?? {}).reduce((x, v) => x + v.gols, 0);
      exigir(marcados <= pro, `${tid}: o jogo ${a.de.timeId} x ${a.para.timeId} tem ${marcados} gols marcados para ${pro} do placar`);
      for (const [u, v] of Object.entries(a.artilheiros ?? {})) gols[u] = (gols[u] ?? 0) + v.gols;
    }
    const resumo = m.docs.get(`times/${tid}/resumo/geral`) ?? {};
    for (const [k, v] of Object.entries(soma)) exigir((resumo[k] ?? 0) === v, `${tid}: retrospecto com ${k} = ${resumo[k] ?? 0}, mas os jogos finalizados somam ${v}`);
    const noResumo = Object.fromEntries(Object.entries(resumo.jogadores ?? {}).map(([u, v]) => [u, v.gols]).filter(([, g]) => g !== 0));
    exigir(JSON.stringify(Object.entries(noResumo).sort()) === JSON.stringify(Object.entries(gols).sort()), `${tid}: gols por jogador no resumo ${JSON.stringify(noResumo)}, marcados nos jogos ${JSON.stringify(gols)}`);
    const ordenados = fins.map(([, a]) => a).sort((x, y) => ms(y.finalizadoEm) - ms(x.finalizadoEm));
    const empate = new Set(ordenados.map((a) => ms(a.finalizadoEm))).size !== ordenados.length;
    const forma = ordenados.slice(0, 5).map((a) => { const souDe = a.de.timeId === tid; return letra(souDe ? a.resultado.golsDe : a.resultado.golsPara, souDe ? a.resultado.golsPara : a.resultado.golsDe); });
    if (!empate) exigir(JSON.stringify(t.forma ?? []) === JSON.stringify(forma), `${tid}: forma ${JSON.stringify(t.forma ?? [])}, os últimos jogos dão ${JSON.stringify(forma)}`);
  }
  // Pares: no máximo um em andamento; convites esperando: no máximo 10 por time.
  const pares = new Map();
  for (const s of m.sombra.values()) if (emAndamento(s, agora)) { const k = [s.de, s.para].sort().join('|'); pares.set(k, (pares.get(k) ?? 0) + 1); }
  for (const [k, n] of pares) exigir(n <= 1, `${n} amistosos em andamento ao mesmo tempo entre ${k.replace('|', ' e ')}`);
  for (const dn of m.donos) {
    const n = [...m.sombra.values()].filter((s) => s.de === timeId(dn) && s.status === 'pendente' && emAndamento(s, agora)).length;
    exigir(n <= 10, `${timeId(dn)} tem ${n} convites esperando resposta`);
  }
  // Resultado que valeu nunca muda.
  for (const s of m.sombra.values()) {
    const e = situacao(s, agora);
    if (e.status !== 'finalizado') continue;
    const k = JSON.stringify(e.resultado);
    if (m.resultados.has(s.id)) exigir(m.resultados.get(s.id) === k, `${s.id}: o resultado mudou de ${m.resultados.get(s.id)} para ${k}`);
    m.resultados.set(s.id, k);
  }
}

// ─── Ações ────────────────────────────────────────────────────────────────────
/** Um amistoso para agir: quase sempre um em que a ação faz sentido agora; às vezes qualquer um (para testar as recusas). */
const escolher = (m, d, base, viavel) => { const lista = [...m.sombra.values()].filter((x) => !x.encerrado && base(x)); const bons = lista.filter(viavel); if (!bons.length && d.chance(0.75)) return undefined; return d.pick(bons.length && d.chance(0.85) ? bons : lista); };
const amistososDe = (m, tid) => [...m.sombra.values()].filter((s) => !s.encerrado && (s.de === tid || s.para === tid));
function quemAge(m, d, tid) {
  const t = timeDoc(m, tid);
  if (!t) return d.pick(m.donos);
  if (d.chance(0.8)) return t.donoId;
  if (d.chance(0.6)) { const cap = t.membros.find((u) => t.camisas?.[u]?.capitao); if (cap) return cap; }
  return d.pick([...t.membros, d.pick(m.donos)]);
}
const quandoSorteado = (d) => {
  const t = relogio.agora + d.pick([-2 * HORA, 10 * MIN, 45 * MIN, 3 * HORA, 3 * HORA, 20 * HORA, 20 * HORA, 2 * DIA, 2 * DIA, 5 * DIA, 15 * DIA, 125 * DIA]) + d.int(0, 6) * 5 * MIN;
  return Math.floor(t / MIN) * MIN;
};
const golsSorteados = (d) => d.pick([0, 1, 2, 3, d.int(0, 9)]);

const ACOES = {
  async propor(m, d) {
    const tid = timeId(d.pick(m.donos));
    const adv = d.chance(0.95) ? timeId(d.pick(m.donos.filter((x) => timeId(x) !== tid))) : tid;
    const uid = quemAge(m, d, tid);
    const quando = quandoSorteado(d);
    const r = await pedir(m, uid, { action: 'amistoso_propor', timeId: tid, adversarioId: adv, ...dataHora(quando), local: 'Arena Central', modalidade: '' }, { quando });
    return `${uid} (${tid}) convida ${adv} para ${new Date(quando - 3 * HORA).toISOString().slice(5, 16)}: ${r.ok ? 'aceito' : `recusado (${r.code})`}`;
  },
  async responder(m, d) {
    const s = escolher(m, d, (x) => x.status === 'pendente', (x) => x.quando > relogio.agora && x.respostaAte > relogio.agora);
    if (!s) return null;
    const tid = d.chance(0.85) ? s.vez : (s.vez === s.de ? s.para : s.de);
    const uid = quemAge(m, d, tid);
    const aceitar = d.chance(0.75);
    const r = await pedir(m, uid, { action: 'amistoso_responder', timeId: tid, amistosoId: s.id, aceitar });
    return `${uid} (${tid}) ${aceitar ? 'aceita' : 'recusa'} ${s.id.slice(0, 4)}: ${r.ok ? 'ok' : `recusado (${r.code})`}`;
  },
  async sugerir(m, d) {
    const s = escolher(m, d, (x) => x.status === 'pendente', (x) => x.quando > relogio.agora && x.respostaAte > relogio.agora);
    if (!s) return null;
    const tid = d.chance(0.85) ? s.vez : (s.vez === s.de ? s.para : s.de);
    const uid = quemAge(m, d, tid);
    const quando = d.chance(0.1) ? s.quando : quandoSorteado(d);
    const r = await pedir(m, uid, { action: 'amistoso_sugerir', timeId: tid, amistosoId: s.id, ...dataHora(quando), local: 'Quadra Nova' }, { quando });
    return `${uid} (${tid}) sugere outra data para ${s.id.slice(0, 4)}: ${r.ok ? 'ok' : `recusado (${r.code})`}`;
  },
  async cancelar(m, d) {
    const s = escolher(m, d, (x) => ['pendente', 'aceito'].includes(x.status), (x) => x.quando > relogio.agora);
    if (!s) return null;
    const tid = d.pick([s.de, s.para]);
    const uid = quemAge(m, d, tid);
    const r = await pedir(m, uid, { action: 'amistoso_cancelar', timeId: tid, amistosoId: s.id });
    return `${uid} (${tid}) desmarca ${s.id.slice(0, 4)}: ${r.ok ? 'ok' : `recusado (${r.code})`}`;
  },
  async placar(m, d) {
    const s = escolher(m, d, (x) => ['aceito', 'placar'].includes(x.status), (x) => (x.status === 'aceito' ? x.quando <= relogio.agora && relogio.agora < x.quando + FINALIZAR : x.proposta.vence > relogio.agora));
    if (!s) return null;
    const tid = s.status === 'placar' && d.chance(0.8) ? (s.proposta.por === s.de ? s.para : s.de) : d.pick([s.de, s.para]);
    const uid = quemAge(m, d, tid);
    const [gm, go] = [golsSorteados(d), golsSorteados(d)];
    const r = await pedir(m, uid, { action: 'amistoso_placar', timeId: tid, amistosoId: s.id, golsMeu: gm, golsOutro: go });
    return `${uid} (${tid}) informa ${gm} x ${go} em ${s.id.slice(0, 4)}: ${r.ok ? 'ok' : `recusado (${r.code})`}`;
  },
  async confirmar(m, d) {
    const s = escolher(m, d, (x) => x.status === 'placar', (x) => x.proposta.vence > relogio.agora);
    if (!s) return null;
    const tid = d.chance(0.85) ? (s.proposta.por === s.de ? s.para : s.de) : s.proposta.por;
    const uid = quemAge(m, d, tid);
    const recusar = s.proposta.rodada === 2 ? d.chance(0.4) : d.chance(0.1);
    const r = await pedir(m, uid, { action: recusar ? 'amistoso_recusar_placar' : 'amistoso_confirmar', timeId: tid, amistosoId: s.id });
    return `${uid} (${tid}) ${recusar ? 'não concorda de novo com' : 'confirma'} o placar de ${s.id.slice(0, 4)}: ${r.ok ? 'ok' : `recusado (${r.code})`}`;
  },
  async artilheiros(m, d) {
    const s = d.pick([...m.sombra.values()].filter((x) => !x.encerrado && situacao(x, relogio.agora).status === 'finalizado'));
    if (!s) return null;
    const tid = d.pick([s.de, s.para]);
    const t = timeDoc(m, tid);
    const uid = quemAge(m, d, tid);
    const res = situacao(s, relogio.agora).resultado;
    const doTime = s.de === tid ? res.golsDe : res.golsPara;
    const gols = {};
    let resta = doTime + (d.chance(0.1) ? 1 : 0);
    for (const u of [...t.membros, ...(d.chance(0.1) ? ['intruso'] : [])]) { if (resta <= 0 || d.chance(0.4)) continue; const g = d.int(1, resta); gols[u] = g; resta -= g; }
    const r = await pedir(m, uid, { action: 'amistoso_artilheiros', timeId: tid, amistosoId: s.id, gols });
    return `${uid} (${tid}) marca os gols de ${s.id.slice(0, 4)} ${JSON.stringify(gols)}: ${r.ok ? 'ok' : `recusado (${r.code})`}`;
  },
  async apurar(m, d) {
    const tid = timeId(d.pick(m.donos));
    const t = timeDoc(m, tid);
    const uid = t ? d.pick(t.membros) : d.pick(m.donos);
    const r = await pedir(m, uid, { action: 'amistoso_apurar', timeId: tid });
    return `${uid} abre os jogos do ${tid}: ${r.ok ? `${r.body.apurados} apurado(s)` : `recusado (${r.code})`}`;
  },
  async elenco(m, d) {
    const tid = timeId(d.pick(m.donos));
    const t = timeDoc(m, tid);
    if (!t) return null;
    const fora = t.membros.filter((u) => u !== t.donoId);
    const todos = [`${t.donoId}c`, `${t.donoId}j1`, `${t.donoId}j2`, `${t.donoId}j3`];
    if (fora.length && d.chance(0.6)) { const u = d.pick(fora); t.membros = t.membros.filter((x) => x !== u); return `${u} sai do ${tid}`; }
    const u = d.pick(todos.filter((x) => !t.membros.includes(x)));
    if (!u) return null;
    t.membros.push(u);
    t.jogadores[u] = { nome: `Jogador ${u}` };
    if (u.endsWith('c')) t.camisas[u] = { capitao: true };
    return `${u} entra no ${tid}`;
  },
  async ajustes(m, d) {
    const dn = d.pick(m.donos);
    const t = timeDoc(m, timeId(dn));
    if (t && (t.semAmistosos ? d.chance(0.8) : d.chance(0.3))) { t.semAmistosos = !t.semAmistosos; return `${timeId(dn)} ${t.semAmistosos ? 'pausa' : 'volta a aceitar'} convites`; }
    const outro = d.pick(m.donos.filter((x) => x !== dn));
    const k = `users/${dn}/blocked/${outro}`;
    if (m.docs.has(k)) { m.docs.delete(k); return `${dn} desbloqueia ${outro}`; }
    if (!d.chance(0.3)) return null;
    m.docs.set(k, {});
    return `${dn} bloqueia ${outro}`;
  },
  async encerrar(m, d) {
    const dn = d.pick(m.donos);
    const tid = timeId(dn);
    if (!timeDoc(m, tid)) { novoTime(m, d, dn); return `${dn} cria um time novo no lugar (${tid})`; }
    if (!d.chance(0.25)) return null;
    const r = await A.executarAmistoso(m.db, dn, { action: 'time_encerrar', timeId: tid });
    exigir(r.ok, `o dono não conseguiu apagar o ${tid}: ${r.error}`);
    for (const s of amistososDe(m, tid)) {
      const aberta = ['pendente', 'aceito', 'placar'].includes(s.status);
      // A cópia do adversário fica como histórico (cancelada se estava em aberto) e para de contar.
      const outro = s.de === tid ? s.para : s.de;
      const c = copia(m, outro, s.id);
      exigir(c && c.adversarioEncerrado === true && (!aberta || c.status === 'cancelado'), `${s.id}: ao apagar o ${tid}, a cópia do ${outro} devia ficar ${aberta ? 'cancelada e ' : ''}marcada como de time apagado`);
      s.encerrado = true;
    }
    exigir(![...m.docs.keys()].some((k) => k.startsWith(`times/${tid}/`) || k === `times/${tid}`), `sobrou algo do ${tid} depois de apagar`);
    return `${dn} apaga o ${tid}`;
  },
  diaDoJogo(m, d) {
    const s = d.pick([...m.sombra.values()].filter((x) => !x.encerrado && x.status === 'aceito' && x.quando > relogio.agora));
    if (!s) return null;
    relogio.agora = s.quando + d.int(1, 20) * 15 * MIN;
    return `chega o dia do jogo ${s.id.slice(0, 4)} (${s.de} x ${s.para})`;
  },
  async tempo(m, d) {
    const salto = d.pick([d.int(5, 60) * MIN, d.int(5, 60) * MIN, d.int(1, 12) * HORA, d.int(1, 12) * HORA, d.int(1, 4) * DIA, d.int(5, 35) * DIA]);
    relogio.agora += salto;
    return `passam ${salto >= DIA ? `${Math.round(salto / DIA)} dia(s)` : `${Math.round(salto / MIN)} min`}`;
  },
};
const PESOS = { propor: 14, responder: 14, sugerir: 6, cancelar: 4, placar: 16, confirmar: 14, artilheiros: 7, apurar: 5, elenco: 3, ajustes: 3, encerrar: 1, diaDoJogo: 8, tempo: 12 };
const SORTEIO = Object.entries(PESOS).flatMap(([a, p]) => Array(p).fill(a));

// ─── Uma temporada ────────────────────────────────────────────────────────────
function gerarPassos(semente) {
  const d = dado(mulberry32(semente ^ 0x5bd1e995));
  return Array.from({ length: d.int(40, 200) }, () => ({ acao: d.pick(SORTEIO), s: d.int(1, 2 ** 31 - 1) }));
}

async function jogar(semente, passos, log = []) {
  const d0 = dado(mulberry32(semente ^ 0x77));
  relogio.agora = Date.parse('2026-12-10T15:00:00Z') + d0.int(0, 600) * MIN;
  let seqId = 0;
  const docs = new Map();
  const m = { docs, db: criarDb(docs, () => `a${String(++seqId).padStart(19, '0')}`), donos: Array.from({ length: d0.int(2, 5) }, (_, i) => `d${i + 1}`), sombra: new Map(), geracao: {}, resultados: new Map() };
  for (const dn of m.donos) novoTime(m, d0, dn);
  log.push(`${m.donos.length} times: ${m.donos.map((dn) => `${timeId(dn)} (${MOD.modalidadesDoTime(timeDoc(m, timeId(dn))).join('/')})`).join(', ')}`);
  for (let n = 0; n < passos.length; n++) {
    const d = dado(mulberry32(passos[n].s));
    relogio.rnd = d.rnd;
    relogio.agora += d.int(1, 20) * MIN;
    try {
      const descricao = await ACOES[passos[n].acao](m, d);
      if (descricao) log.push(`${n}: ${descricao}`);
      conferir(m);
    } catch (err) {
      throw Object.assign(err instanceof Falha ? err : new Falha(`${passos[n].acao} deu erro: ${err.stack ?? err}`), { passo: n, log });
    }
  }
}

const resumo = new Map();
const contar = (log) => {
  if (!process.env.SIMULACAO_RESUMO) return;
  if (process.env.SIMULACAO_RESUMO === 'motivos') for (const l of log) { const x = /\) (\S+) .*recusado \(([\w-]+)\)/.exec(l); if (x) resumo.set(`${x[1]}:${x[2]}`, (resumo.get(`${x[1]}:${x[2]}`) ?? 0) + 1); }
  for (const l of log) for (const [rotulo, re] of [['convite aceito', /convida .*: aceito/], ['convite recusado', /convida .*: recusado/], ['aceita', /aceita .*: ok/], ['recusa', /recusa .*: ok/], ['sugere', /sugere .*: ok/], ['desmarca', /desmarca .*: ok/], ['placar', /informa .*: ok/], ['confirma', /confirma .*: ok/], ['sem acordo', /não concorda de novo .*: ok/], ['artilheiros', /marca os gols .*: ok/], ['apurou', /[1-9] apurado/], ['apaga time', /apaga o/], ['time novo', /cria um time novo/], ['bloqueia', /bloqueia/], ['pedido recusado', /recusado \(/]]) if (re.test(l)) resumo.set(rotulo, (resumo.get(rotulo) ?? 0) + 1);
};
const tentar = async (semente, passos) => { const log = []; try { await jogar(semente, passos, log); return null; } catch (err) { return err; } finally { contar(log); } };

async function reduzir(semente, passos, erro) {
  const assinatura = (e) => String(e.message).replace(/[a-z]?[0-9]+/g, '#').slice(0, 50);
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

test(`simulação: ${TEMPORADAS} temporadas de amistosos entre times (semente ${SEMENTE})`, { timeout: 30 * 60_000 }, async () => {
  const gerador = mulberry32(SEMENTE);
  const falhas = [];
  for (let i = 0; i < TEMPORADAS && falhas.length < 4; i++) {
    const semente = Math.floor(gerador() * 2 ** 31);
    const passos = gerarPassos(semente);
    const erro = await tentar(semente, passos);
    if (!erro) continue;
    if (!(erro instanceof Falha)) throw erro;
    const menor = await reduzir(semente, passos, erro);
    falhas.push([
      `✗ ${menor.erro.message}`,
      `  temporada: semente ${semente}; menor sequência (${menor.passos.length} de ${passos.length} passos):`,
      ...(menor.erro.log ?? []).map((l) => '    ' + l),
      `  repetir: SIMULACAO_SEMENTE=${SEMENTE} SIMULACAO_TEMPORADAS=${i + 1}`,
    ].join('\n'));
  }
  if (process.env.SIMULACAO_RESUMO) console.log([...resumo].map(([k, v]) => `${k}: ${v}`).join(' · '));
  assert.equal(falhas.length, 0, '\n' + falhas.join('\n\n'));
});

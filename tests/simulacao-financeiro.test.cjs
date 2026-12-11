// ROBÔ DE SIMULAÇÃO DO FINANCEIRO DA TURMA (app: financeiro/dominio.ts · servidor: partidaEnvio.ts + financeiroRecebimentos.ts)
// =========================================================================================================================
// Simula meses de uma turma com o financeiro ligado: o organizador define mensalistas, avulsos e isentos, muda a
// mensalidade, a diária e o vencimento, marca e desfaz mensalidades à mão (no mês atual e no anterior), lança e exclui
// despesas; cria partidas (cada jogador nasce com o pagamento da "foto do financeiro"), marca e desmarca pagamentos na
// lista (diária, convidado, mensalidade recebida na partida), envia para a turma e corrige depois; membros saem da turma;
// o tempo passa e vira o mês. Usa AS MESMAS regras da tela (dominio.ts do app: foto, pagamento inicial, marcar pagamento,
// recebimentos, totais do mês) e a MESMA transação do servidor (enviarPartida), num Firestore em memória.
//
// O robô guarda o "caderno" do tesoureiro: o dinheiro que de fato entrou (cada mensalidade conta uma vez só por mês e
// membro; cada diária e cada convidado pago numa partida) e as despesas. Depois de cada passo confere que:
//   - o saldo em caixa (a mesma conta da tela) é o saldo inicial + o que entrou − as despesas do caderno;
//   - as entradas e saídas de cada mês (totaisDe) e o "recebido de mensalidades" (resumoDoMes) batem com o caderno;
//   - cada mensalidade aparece paga exatamente quando o caderno diz que foi paga;
//   - o total de cada partida e o total das partidas por mês (financeiroMeses) batem com o que foi recebido nelas.
//
// Rodar (precisa do app ao lado, em ../tugyn; sem ele o teste é pulado):
//   npm test                                         → ~60 turmas (semente nova a cada vez)
//   SIMULACAO_TURMAS=2000 node --test tests/simulacao-financeiro.test.cjs   → modo longo
//   SIMULACAO_SEMENTE=123 ...                        → repete exatamente a mesma bateria
//   SIMULACAO_RESUMO=1                               → mostra quantas vezes cada situação aconteceu
//   SIMULACAO_TUDO=1                                 → passa também pelos problemas já conhecidos (ver CONHECIDOS)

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
const DOMINIO_APP = path.resolve(root, '../tugyn/src/screens/Turmas/financeiro/dominio.ts');

// PROBLEMAS JÁ ENCONTRADOS PELO ROBÔ E AINDA SEM CORREÇÃO: o robô evita o caminho até corrigir. Ao corrigir, APAGUE a
// linha. SIMULACAO_TUDO=1 passa por todos.
const CONHECIDOS = new Set(process.env.SIMULACAO_TUDO ? [] : [
  // (vazio: os 4 problemas achados em 2026-12-09 foram corrigidos: desfazer a mensalidade recebida numa partida, mensalidade
  // paga duas vezes, valor da mensalidade de um mês passado e pagamento de quem saiu da turma)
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

// ─── Módulos (servidor e regras da tela) ──────────────────────────────────────
const transpilar = (arquivo) => ts.transpileModule(fs.readFileSync(arquivo, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
function load(arquivo, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(transpilar(arquivo), { exports: module.exports, module, require: (name) => { if (!(name in dependencies)) throw Error('Dependência inesperada ' + name); return dependencies[name]; }, Date, Intl, JSON, Math, console: { log() {}, error() {}, warn() {} }, process, encodeURIComponent });
  return module.exports;
}
const lib = (f) => path.join(root, 'api/_lib', f);
const relogio = { agora: 0 };
const carimbo = (ms) => ({ toMillis: () => ms });
const SERVER = { servidor: true };
const validation = { isSafeUid: (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) };
const estatisticas = load(lib('estatisticas.ts'), { './validation': validation });
const firestore = { FieldValue: { serverTimestamp: () => SERVER, increment: (n) => ({ incremento: n }) }, Timestamp: { fromMillis: carimbo } };
const R = load(lib('financeiroRecebimentos.ts'), { './validation': validation });
const mod = load(lib('partidaEnvio.ts'), { 'firebase-admin/firestore': firestore, './estatisticas': estatisticas, './validation': validation, './financeiroRecebimentos': R, './novidadesServidor': { novidadeLigadaNoServidor: async () => true } });
const APP = fs.existsSync(DOMINIO_APP) ? load(DOMINIO_APP, {}) : null;

// ─── Firestore em memória ─────────────────────────────────────────────────────
const clonar = (v) => (Array.isArray(v) ? v.map(clonar) : v && typeof v === 'object' && typeof v.toMillis !== 'function' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clonar(x)])) : v);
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
  return {
    doc: (key) => ({ key }),
    runTransaction: async (fn) => {
      const ops = [];
      const tx = { get: async (r) => snap(r.key), set: (r, data, opts) => ops.push(['set', r.key, data, opts]), update: (r, data) => ops.push(['update', r.key, data]) };
      const out = await fn(tx);
      for (const [op, key, data, opts] of ops) {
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
}

class Falha extends Error {}
const exigir = (cond, msg) => { if (!cond) throw new Falha(msg); };

// ─── Turma ────────────────────────────────────────────────────────────────────
const T = 'turmas/t1';
const ref = {
  turma: T, config: `${T}/financeiro/config`, participante: (id) => `${T}/participantes/${id}`, tipo: (id) => `${T}/financeiroMembros/${id}`,
  mensalidade: (mes, id) => `${T}/mensalidades/${mes}_${id}`, recebimentos: (pid) => `${T}/recebimentosPartida/${pid}`, mesTotal: (mes) => `${T}/financeiroMeses/${mes}`,
  despesa: (id) => `${T}/despesas/${id}`,
};
const pad = (n) => String(n).padStart(2, '0');
const diaBR = (ms) => { const b = new Date(ms - 3 * HORA); return `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())}`; };
const mesBR = (ms) => diaBR(ms).slice(0, 7);
const lerDocs = (docs, prefixo) => [...docs].filter(([k]) => k.startsWith(prefixo)).map(([k, v]) => [k.slice(prefixo.length), v]);
const config = (m) => APP.lerConfig(m.docs.get(ref.config));
const tipos = (m) => Object.fromEntries(lerDocs(m.docs, `${T}/financeiroMembros/`).map(([id, v]) => [id, v.tipo]));
const tipoDe = (m, id) => tipos(m)[id] ?? 'avulso';
const mensalidades = (m) => lerDocs(m.docs, `${T}/mensalidades/`).map(([id, v]) => APP.lerMensalidade(id, v)).filter(Boolean);
const membrosAtuais = (m) => { const t = m.docs.get(ref.turma); return new Set([...t.participantes, t.creatorId]); };

// ─── Caderno (o dinheiro que de fato entrou) e conferências ───────────────────
// caderno.mensal: "mes|pid" → { valor, origem: 'manual' | partidaId }. caderno.partidas: pid → { mes, itens: [{ tipo, pid, nome, valor }] }.
function esperado(m) {
  const c = m.caderno;
  const porMes = new Map();
  const somar = (mes, campo, v) => { const x = porMes.get(mes) ?? { entradas: 0, saidas: 0, mensalidades: 0 }; x[campo] += v; porMes.set(mes, x); };
  for (const [k, e] of c.mensal) { const mes = k.split('|')[0]; somar(mes, 'entradas', e.valor); somar(mes, 'mensalidades', e.valor); }
  for (const p of c.partidas.values()) for (const it of p.itens) if (it.tipo !== 'mensalidade') somar(p.mes, 'entradas', it.valor);
  for (const d of c.despesas.values()) somar(d.data.slice(0, 7), 'saidas', d.valor);
  const caixa = c.saldoInicial + [...porMes.values()].reduce((s, x) => s + x.entradas - x.saidas, 0);
  return { porMes, caixa };
}

function conferir(m) {
  const { docs } = m;
  const cfg = config(m);
  const mens = mensalidades(m);
  const recebimentos = lerDocs(docs, `${T}/recebimentosPartida/`).map(([pid, v]) => ({ partidaId: pid, data: v.data, itens: v.itens, total: v.total }));
  const despesas = lerDocs(docs, `${T}/despesas/`).map(([id, v]) => ({ id, ...v }));
  const e = esperado(m);
  // Cada partida: total = soma dos itens; itens = o que foi recebido (com o valor certo).
  for (const r of recebimentos) {
    exigir(r.total === r.itens.reduce((s, it) => s + it.valor, 0), `${r.partidaId}: total ${r.total} diferente da soma dos itens`);
    const esp = m.caderno.partidas.get(r.partidaId);
    const chave = (it) => `${it.tipo}|${it.participanteId ?? it.pid ?? ''}|${it.tipo === 'convidado' ? it.nome : ''}|${it.valor}`;
    const gravados = r.itens.map(chave).sort().join(', ');
    const esperados = (esp?.itens ?? []).map(chave).sort().join(', ');
    exigir(gravados === esperados, `${r.partidaId}: recebimentos gravados [${gravados}], esperado [${esperados}]`);
  }
  // Saldo em caixa: a mesma conta da tela (saldoEmCaixa).
  const caixaTela = cfg.saldoInicial + mens.filter((x) => x.pago && x.origem === 'manual').reduce((s, x) => s + x.valor, 0) + recebimentos.reduce((s, r) => s + r.total, 0) - despesas.reduce((s, x) => s + x.valor, 0);
  exigir(caixaTela === e.caixa, `saldo em caixa na tela ${caixaTela}, mas o caderno diz ${e.caixa} (diferença ${caixaTela - e.caixa})`);
  // Cada mês: entradas, saídas e recebido de mensalidades.
  const meses = new Set([...e.porMes.keys(), ...mens.map((x) => x.mes), ...recebimentos.map((r) => r.data.slice(0, 7))]);
  for (const mes of meses) {
    const doMes = (lista, campo) => lista.filter((x) => x[campo]?.slice(0, 7) === mes);
    const tela = APP.totaisDe(mens.filter((x) => x.mes === mes), doMes(recebimentos, 'data'), doMes(despesas, 'data'));
    const esp = e.porMes.get(mes) ?? { entradas: 0, saidas: 0, mensalidades: 0 };
    exigir(tela.entradas === esp.entradas && tela.saidas === esp.saidas, `${mes}: a tela mostra entradas ${tela.entradas} e saídas ${tela.saidas}, o caderno diz ${esp.entradas} e ${esp.saidas}`);
    const resumo = APP.resumoDoMes(cfg, tipos(m), mens, mes, relogio.agora, membrosAtuais(m));
    exigir(resumo.recebidoMensalidades === esp.mensalidades, `${mes}: "recebido de mensalidades" ${resumo.recebidoMensalidades}, o caderno diz ${esp.mensalidades}`);
    // Total das partidas do mês (o que a turma vê com o caixa aberto) = soma dos recebimentos das partidas do mês.
    const totalPartidas = doMes(recebimentos, 'data').reduce((s, r) => s + r.total, 0);
    exigir((docs.get(ref.mesTotal(mes))?.partidas ?? 0) === totalPartidas, `${mes}: total das partidas do mês ${docs.get(ref.mesTotal(mes))?.partidas ?? 0}, mas as partidas somam ${totalPartidas}`);
  }
  // Cada mensalidade: paga exatamente quando o caderno diz.
  for (const x of mens) exigir(x.pago === m.caderno.mensal.has(`${x.mes}|${x.participanteId}`), `mensalidade ${x.mes} de ${x.participanteId} aparece ${x.pago ? 'paga' : 'em aberto'}, o caderno diz ${x.pago ? 'em aberto' : 'paga'}`);
  for (const k of m.caderno.mensal.keys()) { const [mes, id] = k.split('|'); exigir(mens.some((x) => x.mes === mes && x.participanteId === id && x.pago), `mensalidade ${mes} de ${id} foi paga e não aparece paga`); }
}

// ─── Ações ────────────────────────────────────────────────────────────────────
const FORMAS = ['pix', 'dinheiro', 'cartao'];
const membrosDaTurma = (m) => [...membrosAtuais(m)];
const valorCfg = (d) => d.pick([0, 1000, 1500, 2000, 2500, 5000, 9000]);

/** Valor que a mensalidade de um mês deveria ter: o do mês (termos), nunca o de hoje para um mês passado. */
const mensalidadeDoMes = (m, mes) => APP.termosDoMes(config(m), mes).mensalidade;

function salvarConfig(m, mudanca) {
  const antes = config(m);
  const nova = { ...antes, ...mudanca };
  nova.termosAnteriores = APP.termosAoSalvar(antes, nova, mesBR(relogio.agora));
  m.docs.set(ref.config, nova);
}

/** O que o caderno espera de uma partida enviada (regras documentadas do financeiro, calculadas aqui). */
function itensEsperados(m, p, antes) {
  const cfg = config(m);
  // Quem já tinha pagamento gravado nesta partida segue valendo na correção, mesmo tendo saído da turma.
  const membros = new Set([...membrosAtuais(m), ...(antes ?? []).map((a) => a.pid).filter(Boolean)]);
  const ts_ = tipos(m);
  // Mensalidade do mês já paga por outro caminho (à mão ou noutra partida) não entra de novo.
  const pagaPorOutro = new Set(mensalidades(m).filter((x) => x.pago && !(x.origem === 'partida' && x.partidaId === p.pid)).map((x) => `${x.mes}|${x.participanteId}`));
  const valorAntes = (tipo, pid, nome) => antes?.find((a) => a.tipo === tipo && (tipo === 'convidado' ? a.nome === nome : a.pid === pid))?.valor;
  const itens = [];
  for (const j of p.jogadores) {
    if (!j.pago || !FORMAS.includes(j.formaPagamento)) continue;
    if (!j.participanteId) { itens.push({ tipo: 'convidado', pid: null, nome: j.nomeJogador, valor: valorAntes('convidado', null, j.nomeJogador) ?? cfg.convidado }); continue; }
    if (!membros.has(j.participanteId)) continue;
    const tipo = j.recebeuMensalidade && ts_[j.participanteId] === 'mensalista' ? 'mensalidade' : 'diaria';
    if (tipo === 'mensalidade' && pagaPorOutro.has(`${p.mes}|${j.participanteId}`)) continue;
    const padrao = tipo === 'mensalidade' ? mensalidadeDoMes(m, p.mes) : cfg.diaria;
    itens.push({ tipo, pid: j.participanteId, nome: j.nomeJogador, valor: valorAntes(tipo, j.participanteId) ?? padrao });
  }
  return itens;
}

const ACOES = {
  async tipo(m, d) {
    const id = d.pick(membrosDaTurma(m));
    const tipo = d.pick(['mensalista', 'mensalista', 'avulso', 'isento']);
    if (tipo === 'avulso') m.docs.delete(ref.tipo(id)); else m.docs.set(ref.tipo(id), { tipo });
    return `${id} vira ${tipo}`;
  },
  async config(m, d) {
    const qual = d.pick(['mensalidade', 'mensalidade', 'diaria', 'convidado', 'vencimentoDia', 'saldoInicial']);
    const valor = qual === 'vencimentoDia' ? d.int(1, 28) : qual === 'saldoInicial' ? d.int(-5000, 20000) : valorCfg(d);
    salvarConfig(m, { [qual]: valor });
    if (qual === 'saldoInicial') m.caderno.saldoInicial = valor;
    return `config: ${qual} = ${valor}`;
  },
  async marcarMensalidade(m, d) {
    // Tela do Financeiro: mês atual ou o anterior; só mensalista; valor = o da mensalidade já gravada ou o do mês.
    const mes = d.chance(0.75) ? mesBR(relogio.agora) : APP.somarMes(mesBR(relogio.agora), -1);
    const mensalistas = membrosDaTurma(m).filter((id) => tipoDe(m, id) === 'mensalista');
    const id = d.pick(mensalistas);
    if (!id) return ACOES.tipo(m, d);
    const atual = mensalidades(m).find((x) => x.mes === mes && x.participanteId === id);
    if (atual?.pago) {
      // Recebida numa partida: a tela não oferece "Desfazer" (corrige-se na partida).
      if (atual.origem === 'partida') return null;
      // "Desfazer pagamento" (também da recebida numa partida).
      m.docs.set(ref.mensalidade(mes, id), { participanteId: id, mes, valor: atual.valor, pago: false, forma: null, pagoEm: null, origem: 'manual', partidaId: null, marcadoPor: 'org' });
      m.caderno.mensal.delete(`${mes}|${id}`);
      return `desfaz a mensalidade ${mes} de ${id}${atual.origem === 'partida' ? ` (recebida na partida ${atual.partidaId})` : ''}`;
    }
    const valor = atual?.valor ?? mensalidadeDoMes(m, mes);
    const forma = d.pick(FORMAS);
    m.docs.set(ref.mensalidade(mes, id), { participanteId: id, mes, valor, pago: true, forma, pagoEm: carimbo(relogio.agora), origem: 'manual', partidaId: null, marcadoPor: 'org' });
    m.caderno.mensal.set(`${mes}|${id}`, { valor, origem: 'manual' });
    return `marca a mensalidade ${mes} de ${id} paga (${valor})`;
  },
  async despesa(m, d) {
    const existentes = [...m.caderno.despesas.keys()];
    if (existentes.length && d.chance(0.3)) {
      const id = d.pick(existentes);
      m.docs.delete(ref.despesa(id));
      m.caderno.despesas.delete(id);
      return `exclui a despesa ${id}`;
    }
    const id = `d${++m.seq}`;
    const desp = { descricao: 'Quadra', categoria: 'quadra', valor: d.int(1, 30) * 1000, data: diaBR(relogio.agora - d.int(0, 3) * DIA) };
    m.docs.set(ref.despesa(id), desp);
    m.caderno.despesas.set(id, desp);
    return `despesa ${id} de ${desp.valor} em ${desp.data}`;
  },
  async criarPartida(m, d) {
    // Como a tela: a foto do financeiro de agora e cada jogador com o pagamento inicial dela.
    const pid = `p${++m.seq}`;
    const data = relogio.agora - d.int(0, 4) * HORA;
    const mes = mesBR(data);
    const foto = APP.fotoDoFinanceiro(config(m), tipos(m), mensalidades(m), mes, relogio.agora);
    const membros = membrosDaTurma(m).filter(() => d.chance(0.7));
    if (!membros.length) membros.push('org');
    const jogadores = membros.map((id) => ({ participanteId: id, nomeJogador: `Jogador ${id}`, ...APP.pagamentoInicial(id, foto) }));
    for (let i = d.int(0, 3); i > 0; i--) jogadores.push({ participanteId: null, nomeJogador: `Convidado ${pid}-${i}`, ...APP.pagamentoInicial(null, foto) });
    m.partidas.set(pid, { pid, data: new Date(data).toISOString(), mes: diaBR(Math.min(data, relogio.agora)).slice(0, 7), foto, jogadores, rev: 0 });
    return `cria a partida ${pid} (${jogadores.length} jogadores)`;
  },
  async pagar(m, d) {
    const p = d.pick([...m.partidas.values()]);
    if (!p) return ACOES.criarPartida(m, d);
    const j = d.pick(p.jogadores);
    const pago = !j.pago;
    Object.assign(j, APP.aplicarPagamento(j, pago, pago ? d.pick(FORMAS) : null));
    return `${p.pid}: ${j.nomeJogador} ${pago ? `pagou (${j.recebeuMensalidade ? 'mensalidade' : 'diária'})` : 'desmarcado'}${j.travadoPeloFinanceiro ? ' [travado: nada muda]' : ''}`;
  },
  async enviar(m, d) {
    const p = d.pick([...m.partidas.values()]);
    if (!p) return ACOES.criarPartida(m, d);
    const recebimentos = APP.recebimentosDaPartida(p.jogadores, p.foto);
    const corpo = {
      turmaId: 't1', partidaId: p.pid, revisaoEsperada: p.rev,
      partida: { nome: `Partida ${p.pid}`, data: p.data, jogadoresPorTime: 5, metodoSorteio: 'ordem', gerado: true },
      jogadores: p.jogadores.map((j) => ({ id: `j-${j.participanteId ?? j.nomeJogador}`, participanteId: j.participanteId, nomeJogador: j.nomeJogador, pago: j.pago, gols_partida: 0, assistencias: 0 })),
      recebimentos,
    };
    const parsed = mod.parsePartidaEnviada(corpo);
    exigir(parsed.ok, `${p.pid}: o servidor recusou o formato: ${parsed.error}`);
    const anteriorCaderno = m.caderno.partidas.get(p.pid);
    const esperadoItens = itensEsperados(m, p, anteriorCaderno?.itens);
    const r = await mod.enviarPartida(m.db, 'org', parsed.value, relogio.agora);
    if (!r.ok) {
      exigir(['jogador_fora', 'prazo_encerrado'].includes(r.code), `${p.pid}: envio recusado sem motivo esperado: ${r.code} ${r.error}`);
      if (r.code === 'prazo_encerrado') m.partidas.delete(p.pid); // a partida não muda mais
      return `envia ${p.pid}: recusado (${r.code})`;
    }
    p.rev = r.revisao;
    // Caderno: os itens da partida e as mensalidades recebidas nela (uma por mês e membro: já paga por outro caminho não conta de novo).
    for (const [k, e] of m.caderno.mensal) if (e.origem === p.pid) m.caderno.mensal.delete(k);
    const itens = [];
    for (const it of esperadoItens) {
      itens.push(it);
      if (it.tipo !== 'mensalidade') continue;
      const k = `${p.mes}|${it.pid}`;
      exigir(!m.caderno.mensal.has(k), `${p.pid}: o caderno já tinha a mensalidade ${k}`);
      m.caderno.mensal.set(k, { valor: it.valor, origem: p.pid });
    }
    m.caderno.partidas.set(p.pid, { mes: p.mes, itens });
    return `envia ${p.pid}: ${r.alterado ? `aceito (rev ${r.revisao})` : 'sem mudança'}; recebido ${itens.map((i) => `${i.tipo} ${i.valor}`).join(', ') || 'nada'}`;
  },
  async sair(m, d) {
    const t = m.docs.get(ref.turma);
    const id = d.pick(t.participantes.filter((x) => x !== 'org'));
    if (!id || d.chance(0.5)) return null;
    t.participantes = t.participantes.filter((x) => x !== id);
    m.docs.get(ref.participante(id)).status = 'saiu';
    return `${id} sai da turma`;
  },
  async tempo(m, d) {
    const salto = d.pick([d.int(1, 8) * HORA, d.int(1, 3) * DIA, d.int(5, 20) * DIA]);
    relogio.agora += salto;
    return `passam ${Math.round(salto / HORA)} h (hoje ${diaBR(relogio.agora)})`;
  },
};
const PESOS = { tipo: 6, config: 4, marcarMensalidade: 12, despesa: 5, criarPartida: 8, pagar: 22, enviar: 14, sair: 1, tempo: 6 };
const SORTEIO = Object.entries(PESOS).flatMap(([a, p]) => Array(p).fill(a));

// ─── Uma turma ────────────────────────────────────────────────────────────────
function gerarPassos(semente) {
  const d = dado(mulberry32(semente ^ 0x5bd1e995));
  return Array.from({ length: d.int(30, 120) }, () => ({ acao: d.pick(SORTEIO), s: d.int(1, 2 ** 31 - 1) }));
}

async function jogar(semente, passos, log = []) {
  relogio.agora = Date.parse('2026-10-01T15:00:00Z') + Math.floor(mulberry32(semente)() * 60) * DIA;
  const d0 = dado(mulberry32(semente ^ 0x77));
  const membros = ['org', ...Array.from({ length: d0.int(3, 10) }, (_, i) => `m${i + 1}`)];
  const docs = new Map();
  docs.set(ref.turma, { creatorId: 'org', participantes: [...membros], status: 'ativa' });
  for (const id of membros) docs.set(ref.participante(id), { status: 'aprovado', jogos: 0, gols: 0, assistencias: 0 });
  docs.set(`${T}/resumo/atual`, { membros: {} });
  const saldoInicial = d0.int(0, 10) * 1000;
  docs.set(ref.config, { ativo: true, mensalidade: valorCfg(d0) || 5000, vencimentoDia: d0.int(1, 28), diaria: valorCfg(d0), convidado: valorCfg(d0), chavePix: '', recebedor: '', saldoInicial, caixaAberto: false, lembretes: false, termosAnteriores: {} });
  for (const id of membros) if (d0.chance(0.5)) docs.set(ref.tipo(id), { tipo: d0.pick(['mensalista', 'mensalista', 'isento']) });
  const m = { docs, db: fakeDb(docs), seq: 0, partidas: new Map(), caderno: { saldoInicial, mensal: new Map(), partidas: new Map(), despesas: new Map() } };
  conferir(m);
  for (let n = 0; n < passos.length; n++) {
    const d = dado(mulberry32(passos[n].s));
    relogio.agora += d.int(1, 90) * 60_000;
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

const resumo = new Map();
const contar = (log) => {
  if (!process.env.SIMULACAO_RESUMO) return;
  for (const l of log) for (const [nome, re] of [['marca mensalidade', /marca a mensalidade/], ['desfaz mensalidade', /desfaz a mensalidade/], ['desfaz recebida na partida', /recebida na partida/], ['despesa', /despesa d/], ['exclui despesa', /exclui a despesa/], ['partida criada', /cria a partida/], ['pagou diária', /pagou \(diária/], ['pagou mensalidade na partida', /pagou \(mensalidade/], ['travado', /travado/], ['envio aceito', /aceito/], ['envio sem mudança', /sem mudança/], ['envio recusado', /recusado/], ['muda config', /config:/], ['muda tipo', /vira /], ['vira o mês', /passam/]]) if (re.test(l)) resumo.set(nome, (resumo.get(nome) ?? 0) + 1);
};
const tentar = async (semente, passos) => { const log = []; try { await jogar(semente, passos, log); return null; } catch (err) { return err; } finally { contar(log); } };

async function reduzir(semente, passos, erro) {
  const assinatura = (e) => String(e.message).replace(/[0-9]+/g, '#').slice(0, 50);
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

test(`simulação: ${TURMAS} turmas com o financeiro ligado, caixa sempre igual ao caderno (semente ${SEMENTE})`, { timeout: 30 * 60_000, skip: APP ? false : 'o app (../tugyn) não está neste computador' }, async () => {
  const gerador = mulberry32(SEMENTE);
  const falhas = [];
  for (let i = 0; i < TURMAS && falhas.length < 4; i++) {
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

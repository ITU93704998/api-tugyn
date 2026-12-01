import { FieldPath, FieldValue, type Firestore } from "firebase-admin/firestore";
import { filtrosDaRegiao, normalizarTexto } from "./explorarTimes";
import { modalidadesDoTime } from "./modalidadesTime";

/**
 * "Mercado da Bola": jogadores da cidade do time que aceitaram aparecer para donos de time. Pela rota
 * `POST /api/desafios` (ações `mercado_*`, ver `amistosos.ts`).
 *  - Aparecer é escolha do jogador (`mercado/{uid}`, gravado SÓ pelo servidor; as regras não deixam o app ler nem gravar).
 *    Desligado por padrão. Perfil privado, suspenso ou em exclusão nunca aparece, mesmo com a opção ligada.
 *  - Quem vê: só o DONO do time de referência, e só jogadores da cidade DO TIME que jogam uma modalidade dele
 *    (campo/society = futebol no perfil; futsal = futsal).
 *  - Valores: o jogador informa se joga sem cobrar, quanto cobra por jogo e/ou por campeonato. É só informação: o valor
 *    é combinado entre o jogador e o dono do time; o Tugyn não cobra nem intermedia pagamento.
 *  - Vai só o que o perfil público já mostra (nome, @usuário, foto, idade se a pessoa mostra, posições, números e a nota
 *    a partir de 3 avaliações), mais os valores e os dias que a própria pessoa informou.
 *  - Cidade e modalidades são copiadas do perfil quando a pessoa salva (e o app pede `mercado_sincronizar` depois de
 *    editar o perfil). Na listagem o perfil é relido: quem mudou de cidade ou tirou a modalidade não aparece.
 */

export const ESPORTES_MERCADO = ["futebol", "futsal"] as const;
export type EsporteMercado = (typeof ESPORTES_MERCADO)[number];
export const VALOR_MAX = 9999;
export const LIMITE_MERCADO = 20;
export const BUSCA_MAX_MERCADO = 40;
export const MIN_AVALIACOES = 3;
const FOLGA = 10;
const MAX_LOTES = 4;
const UID = /^[A-Za-z0-9]{10,128}$/;
const TIME_ID = /^[A-Za-z0-9_-]{1,128}_[12]$/;
export const VALORES_FILTRO = ["", "gratis", "jogo", "campeonato"] as const;
export type FiltroValor = (typeof VALORES_FILTRO)[number];

export interface PedidoMercadoPerfil {
  action: "mercado_perfil";
  ativo: boolean;
  /** Reais inteiros; null = não cobra por jogo. */
  cobraJogo: number | null;
  cobraCampeonato: number | null;
  /** Dias da semana em que costuma estar livre (0 = domingo … 6 = sábado). */
  dias: number[];
}
export interface PedidoMercadoMeu { action: "mercado_meu" }
export interface PedidoMercadoSincronizar { action: "mercado_sincronizar" }
export interface PedidoMercadoListar {
  action: "mercado_listar";
  timeId: string;
  /** Nome da posição ("" = todas). */
  posicao: string;
  valor: FiltroValor;
  busca: string;
  limite: number;
  cursor: string;
}
export type PedidoMercado = PedidoMercadoPerfil | PedidoMercadoMeu | PedidoMercadoSincronizar | PedidoMercadoListar;

type Parse<T> = { ok: true; value: T } | { ok: false; error: string };
type Doc = Record<string, unknown>;
type Negado = { ok: false; status: number; code: string; error: string };
type Resultado = { ok: true; body?: Record<string, unknown> } | Negado;
const negar = (status: number, code: string, error: string): Negado => ({ ok: false, status, code, error });
const texto = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const contagem = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const ehDia = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 6;
const valorOk = (v: unknown): v is number | null => v === null || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= VALOR_MAX);

export const ehAcaoDoMercado = (action: unknown): boolean => typeof action === "string" && action.startsWith("mercado_");

export const parseMercado = (b: Record<string, unknown>): Parse<PedidoMercado> => {
  switch (b.action) {
    case "mercado_meu":
      return { ok: true, value: { action: "mercado_meu" } };
    case "mercado_sincronizar":
      return { ok: true, value: { action: "mercado_sincronizar" } };
    case "mercado_perfil": {
      if (typeof b.ativo !== "boolean") return { ok: false, error: "Escolha inválida." };
      const cobraJogo = b.cobraJogo ?? null, cobraCampeonato = b.cobraCampeonato ?? null;
      if (!valorOk(cobraJogo) || !valorOk(cobraCampeonato)) return { ok: false, error: `Valor inválido (de R$ 1 a R$ ${VALOR_MAX}).` };
      const dias = b.dias ?? [];
      if (!Array.isArray(dias) || dias.length > 7 || !dias.every(ehDia)) return { ok: false, error: "Dias inválidos." };
      return { ok: true, value: { action: "mercado_perfil", ativo: b.ativo, cobraJogo, cobraCampeonato, dias: [...new Set(dias)].sort((x, y) => x - y) } };
    }
    case "mercado_listar": {
      if (typeof b.timeId !== "string" || !TIME_ID.test(b.timeId)) return { ok: false, error: "Time inválido." };
      const posicao = b.posicao ?? "";
      if (typeof posicao !== "string" || posicao.length > 30) return { ok: false, error: "Posição inválida." };
      const valor = b.valor ?? "";
      if (!(VALORES_FILTRO as readonly unknown[]).includes(valor)) return { ok: false, error: "Filtro de valor inválido." };
      const busca = b.busca ?? "";
      if (typeof busca !== "string" || busca.length > BUSCA_MAX_MERCADO) return { ok: false, error: "Busca inválida." };
      const limite = b.limite === undefined ? LIMITE_MERCADO : b.limite;
      if (!Number.isInteger(limite) || (limite as number) < 1 || (limite as number) > LIMITE_MERCADO) return { ok: false, error: "Limite inválido." };
      const cursor = b.cursor ?? "";
      if (cursor !== "" && (typeof cursor !== "string" || !UID.test(cursor))) return { ok: false, error: "Página inválida." };
      return { ok: true, value: { action: "mercado_listar", timeId: b.timeId, posicao, valor: valor as FiltroValor, busca: normalizarTexto(busca), limite: limite as number, cursor: cursor as string } };
    }
    default:
      return { ok: false, error: "Ação inválida." };
  }
};

// ─── Perfil ───────────────────────────────────────────────────────────────────

/** Ids antigos de esporte no perfil (iguais aos do app). */
const ESPORTE_ANTIGO: Record<string, string> = { futvolei: "futevolei" };
/** `sports` do perfil restrito → { esporte: posições } só dos esportes do mercado. */
export const esportesDoPerfil = (sports: unknown): Partial<Record<EsporteMercado, string[]>> => {
  const saida: Partial<Record<EsporteMercado, string[]>> = {};
  if (!sports || typeof sports !== "object") return saida;
  for (const [chave, valor] of Object.entries(sports as Doc)) {
    const id = ESPORTE_ANTIGO[chave] ?? chave;
    if (!(ESPORTES_MERCADO as readonly string[]).includes(id)) continue;
    const pos = valor && typeof valor === "object" && Array.isArray((valor as Doc).positions) ? ((valor as Doc).positions as unknown[]) : [];
    const atuais = saida[id as EsporteMercado] ?? [];
    saida[id as EsporteMercado] = [...new Set([...atuais, ...pos.filter((p): p is string => typeof p === "string" && p.length > 0 && p.length <= 30)])].slice(0, 8);
  }
  return saida;
};

/** Modalidades do time → esportes do perfil (campo e society são "futebol"). */
export const esportesDoTime = (time: Doc): EsporteMercado[] => {
  const saida = new Set<EsporteMercado>();
  for (const m of modalidadesDoTime(time)) saida.add(m === "futsal" ? "futsal" : "futebol");
  return [...saida];
};

/** Conta que pode aparecer: ativa, sem exclusão em andamento e com perfil público. */
export const contaVisivel = (u: Doc): boolean =>
  (u.status === undefined || u.status === "active") && u.excluindoEm === undefined && u.isPublic !== false;

const cidadeDoPerfil = (u: Doc): { city: string; state: string; cityId: string } | null => {
  const l = u.location && typeof u.location === "object" ? (u.location as Doc) : null;
  const city = texto(l?.city, 100), state = texto(l?.state, 40), cityId = texto(l?.cityId, 60);
  return city && state ? { city, state, cityId } : null;
};

/** O que falta para a pessoa aparecer (null = nada). */
export const pendenciaDoPerfil = (u: Doc, sports: unknown): "perfil-privado" | "sem-cidade" | "sem-modalidade" | null => {
  if (u.isPublic === false) return "perfil-privado";
  if (!cidadeDoPerfil(u)) return "sem-cidade";
  if (Object.keys(esportesDoPerfil(sports)).length === 0) return "sem-modalidade";
  return null;
};

const MENSAGEM_PENDENCIA = {
  "perfil-privado": "Com o perfil privado você não aparece no Mercado da Bola. Deixe o perfil público para ligar.",
  "sem-cidade": "Cadastre a sua cidade no perfil para aparecer no Mercado da Bola.",
  "sem-modalidade": "Adicione futebol ou futsal nas modalidades do perfil para aparecer no Mercado da Bola.",
} as const;

const lerPerfil = async (db: Firestore, uid: string) => {
  const [u, r] = await db.getAll(db.doc(`users/${uid}`), db.doc(`users/${uid}/restrito/perfil`));
  const dados = (u.exists ? u.data() : {}) as Doc;
  // Contas antigas ainda têm `sports` na raiz.
  const sports = (r.exists ? r.get("sports") : undefined) ?? dados.sports;
  return { existe: u.exists, dados, sports, avaliacao: (r.exists ? r.get("avaliacao") : undefined) ?? dados.avaliacao };
};

const preferencias = (d: Doc | undefined) => ({
  ativo: d?.ativo === true,
  cobraJogo: valorOk(d?.cobraJogo) ? (d?.cobraJogo as number | null) : null,
  cobraCampeonato: valorOk(d?.cobraCampeonato) ? (d?.cobraCampeonato as number | null) : null,
  dias: Array.isArray(d?.dias) ? [...new Set((d?.dias as unknown[]).filter(ehDia))].sort((x, y) => x - y) : [],
});

export const meuMercado = async (db: Firestore, uid: string): Promise<Resultado> => {
  const [snap, perfil] = await Promise.all([db.doc(`mercado/${uid}`).get(), lerPerfil(db, uid)]);
  return { ok: true, body: { ...preferencias(snap.exists ? snap.data() : undefined), pendencia: pendenciaDoPerfil(perfil.dados, perfil.sports) } };
};

export const definirMercado = async (db: Firestore, uid: string, p: PedidoMercadoPerfil): Promise<Resultado> => {
  const perfil = await lerPerfil(db, uid);
  if (!perfil.existe) return negar(404, "sem-perfil", "Perfil não encontrado.");
  const ref = db.doc(`mercado/${uid}`);
  if (p.ativo) {
    const pendencia = pendenciaDoPerfil(perfil.dados, perfil.sports);
    if (pendencia) return negar(409, pendencia, MENSAGEM_PENDENCIA[pendencia]);
  }
  await ref.set({
    ativo: p.ativo,
    cobraJogo: p.cobraJogo,
    cobraCampeonato: p.cobraCampeonato,
    dias: p.dias,
    cidade: cidadeDoPerfil(perfil.dados),
    esportes: Object.keys(esportesDoPerfil(perfil.sports)),
    atualizadoEm: FieldValue.serverTimestamp(),
  });
  return { ok: true, body: { ...preferencias(p as unknown as Doc), pendencia: pendenciaDoPerfil(perfil.dados, perfil.sports) } };
};

/** Depois de editar o perfil: copia de novo a cidade e as modalidades (sem o registro, não faz nada). */
export const sincronizarMercado = async (db: Firestore, uid: string): Promise<Resultado> => {
  const ref = db.doc(`mercado/${uid}`);
  const snap = await ref.get();
  if (!snap.exists) return { ok: true, body: { atualizado: false } };
  const perfil = await lerPerfil(db, uid);
  await ref.update({ cidade: cidadeDoPerfil(perfil.dados), esportes: Object.keys(esportesDoPerfil(perfil.sports)), atualizadoEm: FieldValue.serverTimestamp() });
  return { ok: true, body: { atualizado: true } };
};

// ─── Listagem ─────────────────────────────────────────────────────────────────

/** Nota geral (média dos 3 critérios, de 1 a 5) só a partir de 3 avaliações, como no perfil. */
export const notaDoResumo = (resumo: unknown): number | null => {
  const r = resumo && typeof resumo === "object" ? (resumo as Doc) : {};
  const total = contagem(r.total);
  if (total < MIN_AVALIACOES) return null;
  const media = (v: unknown) => Math.min(5, Math.max(1, (typeof v === "number" && Number.isFinite(v) ? v : 0) / total));
  return Math.round(((media(r.convivencia) + media(r.comprometimento) + media(r.fairPlay)) / 3) * 10) / 10;
};

export const passaNoValor = (m: Doc, valor: FiltroValor): boolean => {
  const p = preferencias(m);
  if (valor === "gratis") return p.cobraJogo === null && p.cobraCampeonato === null;
  if (valor === "jogo") return p.cobraJogo !== null;
  if (valor === "campeonato") return p.cobraCampeonato !== null;
  return true;
};

const casaComBusca = (u: Doc, busca: string): boolean =>
  !busca || normalizarTexto(`${texto(u.name, 80)} ${texto(u.userName, 40)}`).includes(busca.replace(/^@/, ""));

const mesmoLugar = (a: { city: string; state: string; cityId: string } | null, timeCidade: unknown): boolean => {
  const t = timeCidade && typeof timeCidade === "object" ? (timeCidade as Doc) : null;
  if (!a || !t) return false;
  const cityId = texto(t.cityId, 60);
  if (cityId && a.cityId) return cityId === a.cityId;
  return normalizarTexto(a.city) === normalizarTexto(texto(t.city, 100)) && a.state === texto(t.state, 40);
};

export const jogadorDoMercado = (uid: string, u: Doc, m: Doc, posicoes: string[], esporte: EsporteMercado, avaliacao: unknown) => {
  const e = u.estatisticas && typeof u.estatisticas === "object" ? (u.estatisticas as Doc) : {};
  return {
    uid,
    nome: texto(u.name, 80),
    userName: texto(u.userName, 40),
    foto: texto(u.profileImage, 500),
    idade: u.mostrarIdade === true && contagem(u.idade) > 0 ? contagem(u.idade) : null,
    esporte,
    posicoes,
    estatisticas: {
      jogos: contagem(e.jogos),
      gols: contagem(e.gols),
      assistencias: contagem(e.assistencias),
      defesas: contagem(e.defesasComoGoleiro),
      semSofrer: contagem(e.jogosSemSofrerGol),
    },
    nota: notaDoResumo(avaliacao),
    ...preferencias(m),
  };
};

export const listarMercado = async (db: Firestore, uid: string, p: PedidoMercadoListar): Promise<Resultado> => {
  const time = await db.doc(`times/${p.timeId}`).get();
  if (!time.exists) return negar(404, "nao-encontrado", "Este time não existe mais.");
  if (time.get("donoId") !== uid) return negar(403, "nao-dono", "Só o dono do time vê o Mercado da Bola.");
  const filtros = filtrosDaRegiao(time.get("cidade"), "cidade");
  if (!filtros) return negar(409, "sem-cidade", "Este time não tem cidade cadastrada.");
  const dadosTime = time.data() as Doc;
  const esportes = esportesDoTime(dadosTime);
  const membros = new Set(Array.isArray(dadosTime.membros) ? (dadosTime.membros as string[]) : []);

  let base = db.collection("mercado").where("ativo", "==", true) as FirebaseFirestore.Query;
  for (const [campo, valor] of filtros) base = base.where(campo, "==", valor);
  base = base.orderBy(FieldPath.documentId());

  const tamanho = p.limite + FOLGA;
  const jogadores: ReturnType<typeof jogadorDoMercado>[] = [];
  let ultimoLido = p.cursor;
  let acabou = false;
  for (let lote = 0; lote < MAX_LOTES && jogadores.length < p.limite && !acabou; lote++) {
    const docs = (await (ultimoLido ? base.startAfter(ultimoLido) : base).limit(tamanho).get()).docs;
    // Filtros do próprio registro antes de ler os perfis (cada perfil custa 2 leituras).
    const candidatos = docs.filter((d) => {
      const m = d.data();
      return d.id !== uid && !membros.has(d.id) && passaNoValor(m, p.valor) && Array.isArray(m.esportes) && esportes.some((e) => (m.esportes as unknown[]).includes(e));
    });
    const refs = candidatos.flatMap((d) => [db.doc(`users/${d.id}`), db.doc(`users/${d.id}/restrito/perfil`)]);
    const lidos = refs.length ? await db.getAll(...refs) : [];
    const porUid = new Map(candidatos.map((d, i) => [d.id, { m: d.data(), u: lidos[i * 2], r: lidos[i * 2 + 1] }]));
    let parouNoMeio = false;
    for (const d of docs) {
      if (jogadores.length >= p.limite) { parouNoMeio = true; break; }
      ultimoLido = d.id;
      const c = porUid.get(d.id);
      if (!c || !c.u.exists) continue;
      const u = c.u.data() as Doc;
      if (!contaVisivel(u) || !mesmoLugar(cidadeDoPerfil(u), dadosTime.cidade) || !casaComBusca(u, p.busca)) continue;
      const sports = (c.r.exists ? c.r.get("sports") : undefined) ?? u.sports;
      const doPerfil = esportesDoPerfil(sports);
      const esporte = esportes.find((e) => doPerfil[e] !== undefined);
      if (!esporte) continue;
      const posicoes = doPerfil[esporte] ?? [];
      if (p.posicao && !posicoes.some((x) => normalizarTexto(x).startsWith(normalizarTexto(p.posicao)))) continue;
      jogadores.push(jogadorDoMercado(d.id, u, c.m, posicoes, esporte, (c.r.exists ? c.r.get("avaliacao") : undefined) ?? u.avaliacao));
    }
    if (docs.length < tamanho && !parouNoMeio) acabou = true;
  }
  return { ok: true, body: { jogadores, esportes, proximoCursor: acabou || !ultimoLido ? null : ultimoLido } };
};

export const executarMercado = (db: Firestore, uid: string, p: PedidoMercado): Promise<Resultado> => {
  switch (p.action) {
    case "mercado_meu":
      return meuMercado(db, uid);
    case "mercado_perfil":
      return definirMercado(db, uid, p);
    case "mercado_sincronizar":
      return sincronizarMercado(db, uid);
    case "mercado_listar":
      return listarMercado(db, uid, p);
  }
};

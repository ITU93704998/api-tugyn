import { FieldValue, type Firestore, type Timestamp } from "firebase-admin/firestore";
import { somarEstatisticas } from "./estatisticas";
import { isSafeUid } from "./validation";

/**
 * Recálculo do resumo geral do perfil (`users/{uid}.estatisticas`) com pendência DURÁVEL.
 *
 * O app grava `recalculosPendentes/{turmaId}.pendentes.{uid} = hora do servidor` NA MESMA TRANSAÇÃO da partida (as regras
 * deixam só o organizador). Se o app fechar, a rede cair ou o servidor falhar, a pendência fica lá e uma rotina do servidor
 * a processa depois. O recálculo é idempotente (refaz a soma do zero), então repetir é seguro.
 *
 * A pendência de um jogador só é apagada se continua com a MESMA hora que foi lida antes do recálculo: se outra partida
 * marcou o jogador de novo no meio do caminho, a nova marca fica para a próxima rodada.
 */

export const PENDENCIAS = "recalculosPendentes";
/** Números de cada membro copiados para o resumo da turma (`turmas/{id}/resumo/atual.membros.{uid}`). */
const CAMPOS_RESUMO = ["jogos", "gols", "assistencias", "vitorias", "jogosComoGoleiro", "golsSofridosComoGoleiro", "jogosSemSofrerGol", "defesasComoGoleiro"] as const;
const inteiro = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/**
 * Refaz no resumo da turma os números destes membros a partir dos documentos oficiais deles (participantes). É o que vale
 * para a partida enviada pelo organizador temporário (que não grava no resumo): o resumo nunca recebe números arbitrários
 * do app dele. Idempotente; só mexe em quem já está no resumo (não acrescenta nem tira ninguém, nem muda nome/foto).
 */
export const sincronizarResumoDaTurma = async (db: Firestore, turmaId: string, uids: string[]): Promise<void> => {
  const alvo = [...new Set(uids)].filter(isSafeUid);
  if (!alvo.length || !isSafeUid(turmaId)) return;
  const resumoRef = db.doc(`turmas/${turmaId}/resumo/atual`);
  await db.runTransaction(async (tx) => {
    const resumo = await tx.get(resumoRef);
    if (!resumo.exists) return;
    const membros = (resumo.get("membros") ?? {}) as Record<string, unknown>;
    const presentes = alvo.filter((uid) => typeof membros[uid] === "object" && membros[uid] !== null);
    if (!presentes.length) return;
    const participantes = await Promise.all(presentes.map((uid) => tx.get(db.doc(`turmas/${turmaId}/participantes/${uid}`))));
    const update: Record<string, unknown> = {};
    participantes.forEach((p, i) => {
      if (!p.exists) return;
      for (const campo of CAMPOS_RESUMO) update[`membros.${presentes[i]}.${campo}`] = inteiro(p.get(campo));
    });
    if (!Object.keys(update).length) return;
    update.atualizadoEm = FieldValue.serverTimestamp();
    tx.update(resumoRef, update);
  });
};

/** Limite de membros de uma turma (o mesmo do app e das regras). */
export const MAX_MEMBROS_RESUMO = 500;
const textoLimitado = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

export interface MembroDoResumo {
  nome: string;
  urlPhoto: string;
  jogos: number;
  gols: number;
  assistencias: number;
  vitorias: number;
  jogosComoGoleiro: number;
  golsSofridosComoGoleiro: number;
  jogosSemSofrerGol: number;
  defesasComoGoleiro: number;
}

/**
 * Mapa `membros` do resumo a partir dos documentos OFICIAIS: só quem está em `turma.participantes` E tem o participante
 * "aprovado", com nome/foto do próprio participante e os números dele (nada vem do app). No máximo 500.
 */
export const membrosDoResumo = (
  participantesDaTurma: unknown,
  docs: { id: string; data: Record<string, unknown> }[],
): Record<string, MembroDoResumo> => {
  const naTurma = new Set(Array.isArray(participantesDaTurma) ? participantesDaTurma.filter((v): v is string => typeof v === "string") : []);
  const membros: Record<string, MembroDoResumo> = {};
  for (const { id, data } of docs) {
    if (Object.keys(membros).length >= MAX_MEMBROS_RESUMO) break;
    if (!isSafeUid(id) || !naTurma.has(id) || data.status !== "aprovado") continue;
    membros[id] = {
      nome: textoLimitado(data.nome, 80),
      urlPhoto: textoLimitado(data.urlPhoto, 500),
      jogos: inteiro(data.jogos),
      gols: inteiro(data.gols),
      assistencias: inteiro(data.assistencias),
      vitorias: inteiro(data.vitorias),
      jogosComoGoleiro: inteiro(data.jogosComoGoleiro),
      golsSofridosComoGoleiro: inteiro(data.golsSofridosComoGoleiro),
      jogosSemSofrerGol: inteiro(data.jogosSemSofrerGol),
      defesasComoGoleiro: inteiro(data.defesasComoGoleiro),
    };
  }
  return membros;
};

/**
 * Reconstrói o resumo inteiro da turma no SERVIDOR (o app não grava mais o resumo completo: as regras só aceitam dele
 * entrar/sair um membro por vez, conferido contra o participante). Usado pela auto-correção quando o resumo diverge
 * ou não existe. Idempotente.
 */
export const reconstruirResumoDaTurma = async (db: Firestore, turmaId: string, participantesDaTurma: unknown): Promise<number> => {
  const snap = await db
    .collection(`turmas/${turmaId}/participantes`)
    .where("status", "==", "aprovado")
    .limit(MAX_MEMBROS_RESUMO + 50)
    .get();
  const membros = membrosDoResumo(participantesDaTurma, snap.docs.map((d) => ({ id: d.id, data: d.data() ?? {} })));
  await db.doc(`turmas/${turmaId}/resumo/atual`).set({ versao: 1, membros, atualizadoEm: FieldValue.serverTimestamp() });
  return Object.keys(membros).length;
};

/** Quantos jogadores são recalculados ao mesmo tempo (cada um = 1 consulta + 1 leitura por turma + 1 escrita). */
const RECALCULOS_SIMULTANEOS = 8;

/**
 * Refaz o resumo geral de um usuário a partir das turmas em que ele está hoje (o mesmo que o próprio perfil soma) e grava em
 * `users/{uid}.estatisticas`. Conta não encontrada (excluída) é ignorada: não cria documento.
 */
export const recalcularUsuario = async (db: Firestore, uid: string): Promise<void> => {
  const turmas = await db
    .collection("turmas")
    .where("participantes", "array-contains", uid)
    .select("status", "ativo")
    .get();
  const participantes = turmas.empty
    ? []
    : await db.getAll(...turmas.docs.map((t) => db.doc(`turmas/${t.id}/participantes/${uid}`)));
  const total = somarEstatisticas(
    turmas.docs.map((t) => t.data()),
    participantes.map((p) => (p.exists ? p.data() : null)),
  );
  try {
    await db.doc(`users/${uid}`).update({ estatisticas: { ...total, atualizadoEm: FieldValue.serverTimestamp() } });
  } catch (erro) {
    if ((erro as { code?: unknown })?.code === 5) return; // NOT_FOUND: conta excluída
    throw erro;
  }
};

/** Recalcula vários, alguns por vez. Falha de um não impede os outros; devolve QUEM falhou (para tentar de novo). */
export const recalcularVarios = async (
  db: Firestore,
  uids: string[],
  recalcular: typeof recalcularUsuario = recalcularUsuario,
): Promise<string[]> => {
  const falhos: string[] = [];
  for (let i = 0; i < uids.length; i += RECALCULOS_SIMULTANEOS) {
    const lote = uids.slice(i, i + RECALCULOS_SIMULTANEOS);
    const resultados = await Promise.allSettled(lote.map((uid) => recalcular(db, uid)));
    resultados.forEach((r, j) => {
      if (r.status === "rejected") falhos.push(lote[j]);
    });
  }
  return falhos;
};

const millis = (valor: unknown): number | null => {
  const ms = (valor as Timestamp | undefined)?.toMillis?.();
  return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
};

/**
 * Apaga as pendências que já foram atendidas. `lidas`: uid → hora da marca lida ANTES do recálculo. Só apaga quem continua
 * com a mesma marca; o documento some quando fica vazio.
 */
const limparAtendidas = async (db: Firestore, turmaId: string, lidas: Map<string, number>): Promise<void> => {
  if (!lidas.size) return;
  const ref = db.doc(`${PENDENCIAS}/${turmaId}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const pendentes = (snap.get("pendentes") ?? {}) as Record<string, unknown>;
    const apagar = [...lidas].filter(([uid, ms]) => millis(pendentes[uid]) === ms).map(([uid]) => uid);
    if (!apagar.length) return;
    if (apagar.length === Object.keys(pendentes).length) tx.delete(ref);
    else tx.update(ref, Object.fromEntries(apagar.map((uid) => [`pendentes.${uid}`, FieldValue.delete()])));
  });
};

/** Lê as marcas atuais de uma turma (só uids seguros). */
const marcasDe = (dados: Record<string, unknown> | undefined): Map<string, number> => {
  const pendentes = (dados?.pendentes ?? {}) as Record<string, unknown>;
  const marcas = new Map<string, number>();
  for (const [uid, valor] of Object.entries(pendentes)) {
    const ms = millis(valor);
    if (isSafeUid(uid) && ms !== null) marcas.set(uid, ms);
  }
  return marcas;
};

/**
 * Pedido do app logo depois do envio (rota `turma-gestao`, ação `estatisticas`): recalcula os jogadores pedidos que são
 * membros e limpa as pendências deles. Devolve quem falhou (continua pendente para a rotina).
 */
export const recalcularDaPartida = async (
  db: Firestore,
  turmaId: string,
  jogadores: string[],
  recalcular: typeof recalcularUsuario = recalcularUsuario,
  sincronizarResumo: typeof sincronizarResumoDaTurma = sincronizarResumoDaTurma,
): Promise<string[]> => {
  const antes = await db.doc(`${PENDENCIAS}/${turmaId}`).get();
  const marcas = marcasDe(antes.exists ? antes.data() : undefined);
  // Resumo da turma primeiro: se falhar, ninguém sai da fila (a rotina tenta de novo, resumo e perfil).
  try {
    await sincronizarResumo(db, turmaId, jogadores);
  } catch (erro) {
    console.warn(JSON.stringify({ evt: "resumo_turma_falhou", turmaId, message: (erro as Error)?.message ?? "erro" }));
    return [...jogadores];
  }
  const falhos = await recalcularVarios(db, jogadores, recalcular);
  const atendidas = new Map([...marcas].filter(([uid]) => jogadores.includes(uid) && !falhos.includes(uid)));
  await limparAtendidas(db, turmaId, atendidas);
  return falhos;
};

export interface ResultadoPendencias {
  turmas: number;
  recalculados: number;
  falhas: number;
  /** Idade da pendência mais antiga atendida/encontrada (ms): é a métrica de atraso. */
  atrasoMaximoMs: number;
  /** Jogadores ignorados por não serem mais membros da turma. */
  ignorados: number;
}

/**
 * Rotina do servidor: processa as turmas com pendência mais antigas primeiro (até `limite`). Só recalcula quem ainda é
 * membro da turma (o resto é limpo sem recálculo). Uma falha de um jogador deixa só ele pendente.
 */
export const processarPendencias = async (
  db: Firestore,
  opcoes: {
    limite?: number;
    agora?: () => number;
    recalcular?: typeof recalcularUsuario;
    sincronizarResumo?: typeof sincronizarResumoDaTurma;
    prazoMs?: number;
  } = {},
): Promise<ResultadoPendencias> => {
  const agora = opcoes.agora ?? Date.now;
  const limite = Math.min(Math.max(opcoes.limite ?? 20, 1), 50);
  const fim = Date.now() + (opcoes.prazoMs ?? 20_000);
  const snap = await db.collection(PENDENCIAS).orderBy("atualizadoEm").limit(limite).get();
  const resultado: ResultadoPendencias = { turmas: snap.size, recalculados: 0, falhas: 0, atrasoMaximoMs: 0, ignorados: 0 };
  for (const doc of snap.docs) {
    if (Date.now() >= fim) break;
    try {
      const marcas = marcasDe(doc.data());
      for (const ms of marcas.values()) resultado.atrasoMaximoMs = Math.max(resultado.atrasoMaximoMs, agora() - ms);
      const turma = await db.doc(`turmas/${doc.id}`).get();
      const membros = new Set(turma.exists && Array.isArray(turma.get("participantes")) ? (turma.get("participantes") as unknown[]) : []);
      const alvo = [...marcas.keys()].filter((uid) => membros.has(uid));
      resultado.ignorados += marcas.size - alvo.length;
      // Falha no resumo da turma: a turma inteira fica na fila (o catch abaixo conta a falha).
      await (opcoes.sincronizarResumo ?? sincronizarResumoDaTurma)(db, doc.id, alvo);
      const falhos = await recalcularVarios(db, alvo, opcoes.recalcular);
      resultado.recalculados += alvo.length - falhos.length;
      resultado.falhas += falhos.length;
      // Quem não é mais membro também sai da fila (o próprio perfil dele recalcula ao abrir).
      // Documento sem nenhuma marca válida não pode ficar na frente da fila para sempre.
      if (marcas.size === 0) await doc.ref.delete();
      else await limparAtendidas(db, doc.id, new Map([...marcas].filter(([uid]) => !falhos.includes(uid))));
    } catch {
      resultado.falhas++;
    }
  }
  if (snap.size) console.log(JSON.stringify({ evt: "estatisticas_pendencias", ...resultado }));
  // Atraso acima de 1 dia: a rotina não está dando conta (ou o recálculo está falhando sempre).
  if (resultado.atrasoMaximoMs > 24 * 3600_000) console.warn(JSON.stringify({ evt: "estatisticas_pendencias_atrasadas", atrasoMaximoMs: resultado.atrasoMaximoMs }));
  return resultado;
};

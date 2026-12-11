import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { isSafeUid } from "./validation";

/**
 * Lista de espera do Jogo do dia (novidade "lista-de-espera"). Com o jogo lotado, quem confirma entra em `espera`; quando
 * abre vaga (desistência ou o organizador tira alguém), a Cloud Function `promoverListaDeEspera` sobe os primeiros da fila
 * numa transação. O aviso "Abriu vaga" nasce da confirmação nova com `daEspera: true` (events.ts, fila durável).
 * A ordem da fila é a mesma do app (src/screens/Turmas/utils/listaDeEspera.ts). Convidados não ocupam vaga.
 */

export const NOVIDADE_LISTA_ESPERA = "lista-de-espera";
const VAGAS_MIN = 2;
const VAGAS_MAX = 60;
const DIA_DOC = /^\d{8}$/;

type Dados = Record<string, unknown>;
const obj = (v: unknown): Dados => (v && typeof v === "object" && !Array.isArray(v) ? (v as Dados) : {});
const ms = (v: unknown): number => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const t = v as { toMillis?: () => number } | null;
  if (t && typeof t.toMillis === "function") {
    const n = t.toMillis();
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
};
const vagasValidas = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= VAGAS_MIN && v <= VAGAS_MAX ? v : null);

/** Início do jogo em ms (dia "AAAA-MM-DD" e horário "HH:MM" de Brasília, UTC-3); null sem horário válido. */
const inicioDoJogo = (dia: unknown, horario: unknown): number | null => {
  if (typeof dia !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dia) || typeof horario !== "string" || !/^\d{2}:\d{2}$/.test(horario)) return null;
  const t = Date.parse(`${dia}T${horario}:00-03:00`);
  return Number.isFinite(t) ? t : null;
};

/** A fila na ordem em que as pessoas sobem: quem foi colocado em 1º (pela ordem disso), depois por chegada; empate pelo id. */
export const filaOrdenada = (espera: unknown): string[] =>
  Object.entries(obj(espera))
    .filter(([id, e]) => isSafeUid(id) && typeof e === "object" && e !== null)
    .map(([id, e]) => ({ id, em: ms((e as Dados).em), prioridade: ms((e as Dados).prioridadeEm) }))
    .sort((a, b) => {
      const pa = a.prioridade > 0, pb = b.prioridade > 0;
      if (pa !== pb) return pa ? -1 : 1;
      if (pa && a.prioridade !== b.prioridade) return a.prioridade - b.prioridade;
      return a.em - b.em || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    })
    .map((x) => x.id);

/**
 * Quem sobe agora (na ordem). Nada se: partida não aberta, já começou (horário do jogo) ou venceu (`expiraEm`), sem vaga
 * sobrando (inclusive com as vagas baixadas abaixo dos confirmados) ou fila vazia. Sem limite de vagas (o organizador tirou
 * o limite com gente esperando): sobem todos da fila, senão ficariam presos numa fila que nunca anda.
 * `membros` (participantes atuais da turma): quem saiu ou foi removido não sobe; o próximo da fila fica com a vaga.
 */
export const planejarPromocao = (jogo: Dados, agoraMs: number, membros?: ReadonlySet<string>): string[] => {
  const vagas = vagasValidas(jogo.vagas);
  if (jogo.status !== "aberta") return [];
  const inicio = inicioDoJogo(jogo.dia, jogo.horario);
  if (inicio !== null && agoraMs >= inicio) return [];
  const expira = ms(jogo.expiraEm);
  if (expira > 0 && agoraMs >= expira) return [];
  const confirmados = obj(jogo.confirmados);
  const livres = vagas === null ? Infinity : vagas - Object.keys(confirmados).length;
  if (livres <= 0) return [];
  return filaOrdenada(jogo.espera)
    .filter((id) => !Object.prototype.hasOwnProperty.call(confirmados, id) && (!membros || membros.has(id)))
    .slice(0, livres);
};

/**
 * Promove numa transação (relê o documento a cada tentativa: duas desistências ao mesmo tempo nunca promovem a mesma
 * pessoa duas vezes nem passam das vagas). Relê também a turma: só membros atuais sobem, e quem saiu ou foi removido
 * é limpo da fila (assim como quem já está confirmado). A hora é lida a CADA tentativa: uma repetição que cai depois do
 * início do jogo não promove ninguém. Devolve os promovidos.
 */
export async function promoverListaDeEspera(db: Firestore, turmaId: string, diaDoc: string, agora: number | (() => number) = Date.now): Promise<string[]> {
  if (!isSafeUid(turmaId) || !DIA_DOC.test(diaDoc)) return [];
  const ref = db.doc(`turmas/${turmaId}/jogos/${diaDoc}`);
  const turmaRef = db.doc(`turmas/${turmaId}`);
  return db.runTransaction(async (tx) => {
    const [snap, turmaSnap] = await Promise.all([tx.get(ref), tx.get(turmaRef)]);
    if (!snap.exists || !turmaSnap.exists) return [];
    const turma = (turmaSnap.data() ?? {}) as Dados;
    if (turma.status === "encerrada" || turma.ativo === false) return [];
    const membros = new Set(Array.isArray(turma.participantes) ? turma.participantes.filter((p): p is string => typeof p === "string") : []);
    const agoraMs = typeof agora === "function" ? agora() : agora;
    const jogo = (snap.data() ?? {}) as Dados;
    const espera = obj(jogo.espera);
    const confirmados = obj(jogo.confirmados);
    const subir = planejarPromocao(jogo, agoraMs, membros);
    const jaConfirmados = Object.keys(espera).filter((id) => isSafeUid(id) && (Object.prototype.hasOwnProperty.call(confirmados, id) || !membros.has(id)));
    if (!subir.length && !jaConfirmados.length) return [];
    const mudancas: Dados = {};
    for (const id of subir) {
      const e = obj(espera[id]);
      mudancas[`confirmados.${id}`] = {
        nome: typeof e.nome === "string" && e.nome.trim() ? e.nome.slice(0, 60) : "Jogador",
        urlPhoto: typeof e.urlPhoto === "string" ? e.urlPhoto.slice(0, 400) : "",
        em: FieldValue.serverTimestamp(),
        daEspera: true,
      };
      mudancas[`espera.${id}`] = FieldValue.delete();
    }
    for (const id of jaConfirmados) mudancas[`espera.${id}`] = FieldValue.delete();
    tx.update(ref, mudancas);
    return subir;
  });
}

import { createHash } from "node:crypto";
import {
  authorizeAttendanceConfirmed, authorizeGameOpened, authorizeJoinApproved, authorizeJoinRequest,
  authorizeTimeAprovado, authorizeTimeConvocacao, authorizeTimePedido, authorizeVagaDaEspera,
  DEDUPE_MS, DEDUPE_PARTIDA_MS, DEDUPE_TIME_MS, diaDeBrasilia, type TimeForPush,
} from "../../api/_lib/push";
import type { Aviso } from "../../api/_lib/pushEnvio";
import { isSafeUid } from "../../api/_lib/validation";

export type Data = Record<string, unknown>;
export interface Change { id: string; source: string; timeMs: number; turmaId: string; before: Data | null; after: Data | null }
export interface PlannedEvent { id: string; eventTimeMs: number; aviso: Aviso }
const uid = isSafeUid;
const object = (value: unknown): Data => value && typeof value === "object" && !Array.isArray(value) ? value as Data : {};
const active = (turma: Data | null): turma is Data => !!turma && turma.ativo !== false && turma.status !== "encerrada" && uid(turma.creatorId);
function plan(change: Change, type: string, actor: string, aviso: Aviso): PlannedEvent {
  const id = createHash("sha256").update(JSON.stringify([change.source, change.id, type, actor])).digest("hex");
  return { id, eventTimeMs: change.timeMs, aviso };
}

/** Only actual status transitions, never a profile/statistics update of the participant. */
export function participantEvents(change: Change, participantId: string, turma: Data | null, current: Data | null): PlannedEvent[] {
  if (!uid(change.turmaId) || !uid(participantId) || !change.after || !current || !active(turma)) return [];
  const before = change.before?.status;
  const after = change.after.status;
  if (after === "pendente" && before !== "pendente" && current.status === "pendente") {
    const auth = authorizeJoinRequest(participantId, change.turmaId, turma, current);
    if (!auth.ok) return [];
    return [plan(change, "pedido_entrada", participantId, { evento: "pedido_entrada", turmaId: change.turmaId, dedupeKey: auth.dedupeKey, dedupeMs: DEDUPE_MS, recipientUids: [auth.recipientUid], dedupeUid: participantId, draft: auth.draft })];
  }
  if (before === "pendente" && after === "aprovado" && current.status === "aprovado" && Array.isArray(turma.participantes) && turma.participantes.includes(participantId)) {
    const auth = authorizeJoinApproved(turma.creatorId as string, change.turmaId, participantId, turma, current);
    if (!auth.ok) return [];
    return [plan(change, "pedido_aceito", participantId, { evento: "pedido_aceito", turmaId: change.turmaId, dedupeKey: auth.dedupeKey, dedupeMs: DEDUPE_MS, recipientUids: [auth.recipientUid], dedupeUid: participantId, draft: auth.draft })];
  }
  return [];
}

/** Names, photos, withdrawals, closing and reopening are not new attendance/opening events. */
export function gameEvents(change: Change, dayId: string, turma: Data | null, current: Data | null, nowMs: number): PlannedEvent[] {
  if (!uid(change.turmaId) || !active(turma) || !change.after || !current || dayId !== diaDeBrasilia(nowMs).id) return [];
  const events: PlannedEvent[] = [];
  if (!change.before && change.after.status === "aberta" && current.status === "aberta") {
    const creator = change.after.criadoPor;
    if (uid(creator)) {
      const auth = authorizeGameOpened(creator, change.turmaId, dayId, turma, current);
      if (auth.ok && auth.recipientUids.length) events.push(plan(change, "partida_aberta", creator, { evento: "partida_aberta", turmaId: change.turmaId, dedupeKey: auth.dedupeKey, dedupeMs: DEDUPE_PARTIDA_MS, recipientUids: auth.recipientUids, dedupeUid: creator, draft: auth.draft }));
    }
  }
  const previous = object(change.before?.confirmados);
  for (const actor of Object.keys(object(change.after.confirmados))) {
    if (!uid(actor) || Object.prototype.hasOwnProperty.call(previous, actor)) continue;
    const auth = authorizeAttendanceConfirmed(actor, change.turmaId, dayId, turma, current);
    if (auth.ok) events.push(plan(change, "presenca_confirmada", actor, { evento: "presenca_confirmada", turmaId: change.turmaId, dedupeKey: auth.dedupeKey, dedupeMs: DEDUPE_PARTIDA_MS, recipientUids: [auth.recipientUid], dedupeUid: actor, draft: auth.draft }));
    // Lista de espera: quem subiu da fila (gravado pela Cloud Function com daEspera) recebe "Abriu vaga".
    if (object(object(change.after.confirmados)[actor]).daEspera === true) {
      const vaga = authorizeVagaDaEspera(actor, change.turmaId, dayId, turma, current);
      if (vaga.ok) events.push(plan(change, "lista_espera_vaga", actor, { evento: "lista_espera_vaga", turmaId: change.turmaId, dedupeKey: vaga.dedupeKey, dedupeMs: DEDUPE_PARTIDA_MS, recipientUids: [vaga.recipientUid], dedupeUid: actor, draft: vaga.draft }));
    }
  }
  return events;
}

const lista = (value: unknown): string[] => Array.isArray(value) ? value.filter(uid) : [];

/**
 * Times (convocação, pedido pelo link, aprovação): o aviso nasce da mudança salva, sem depender do aparelho continuar aberto.
 * Mesmas autorizações e chaves de dedupe da rota `/api/push` (app antigo): as duas vias reservam a mesma ocorrência e o
 * aviso sai uma vez só. `current` é o documento relido agora: mudança já desfeita não avisa.
 */
export function timeEvents(change: Change, timeId: string, current: Data | null): PlannedEvent[] {
  if (!uid(timeId) || !change.after || !current) return [];
  const time = current as TimeForPush;
  const dono = current.donoId;
  if (!uid(dono)) return [];
  const events: PlannedEvent[] = [];
  const antes = (campo: string) => new Set(lista(change.before?.[campo]));
  const novos = (campo: string) => { const a = antes(campo); return lista(change.after?.[campo]).filter((id) => !a.has(id)); };
  for (const alvo of novos("convidados")) {
    const auth = authorizeTimeConvocacao(dono, timeId, alvo, time);
    if (auth.ok) events.push(plan(change, "time_convocacao", alvo, { evento: "time_convocacao", turmaId: "", dedupeKey: auth.dedupeKey, dedupeMs: DEDUPE_TIME_MS, recipientUids: [auth.recipientUid], dedupeUid: auth.recipientUid, draft: auth.draft }));
  }
  for (const quem of novos("solicitantes")) {
    const auth = authorizeTimePedido(quem, timeId, time);
    if (auth.ok) events.push(plan(change, "time_pedido", quem, { evento: "time_pedido", turmaId: "", dedupeKey: auth.dedupeKey, dedupeMs: DEDUPE_TIME_MS, recipientUids: [auth.recipientUid], dedupeUid: auth.recipientUid, draft: auth.draft }));
  }
  const aprovado = change.after.ultimoAprovado;
  // Só quem ENTROU nesta mudança pela aprovação (membro antigo ou quem aceitou convocação não recebe "você entrou").
  if (uid(aprovado) && lista(change.after.membros).includes(aprovado) && !antes("membros").has(aprovado)) {
    const auth = authorizeTimeAprovado(dono, timeId, aprovado, time);
    if (auth.ok) events.push(plan(change, "time_aprovado", aprovado, { evento: "time_aprovado", turmaId: "", dedupeKey: auth.dedupeKey, dedupeMs: DEDUPE_TIME_MS, recipientUids: [auth.recipientUid], dedupeUid: auth.recipientUid, draft: auth.draft }));
  }
  return events;
}

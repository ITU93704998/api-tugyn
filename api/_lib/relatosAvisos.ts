import type { Firestore } from "firebase-admin/firestore";
import type { Auth } from "firebase-admin/auth";
import { enviarAviso, type Aviso } from "./pushEnvio";
import { RELATOS, type Categoria } from "./relatos";

/**
 * Avisos de relato para os ADMINISTRADORES (painel › Relatos do app › "Como sou avisado").
 *
 * Cada administrador liga o que quer em `adminAvisos/{uid}` (só o servidor lê e grava: as regras do Firestore negam tudo
 * que não tem regra). O push vai para os aparelhos da mesma conta no app do Tugyn, com o tipo "aviso_geral" (o toque só abre
 * o app). Antes de enviar, confere de novo a permissão `admin` de cada conta: quem deixou de ser administrador não recebe.
 * O aviso nunca leva o texto do relato nem quem enviou, só o tipo.
 */

export const COLECAO_AVISOS_ADMIN = "adminAvisos";
const MAX_ADMINS = 20;

export interface PreferenciasAvisos {
  /** Push a cada relato novo. */
  relatoNovo: boolean;
  /** Um push por dia (na rotina diária, por volta do meio-dia) só se houver relato sem resposta. */
  resumoDiario: boolean;
}

export const PREFERENCIAS_PADRAO: PreferenciasAvisos = { relatoNovo: false, resumoDiario: false };

const ROTULO: Record<Categoria, string> = { erro: "Algo não funciona", duvida: "Dúvida", sugestao: "Sugestão", conta: "Conta ou login", outro: "Outro assunto" };
export const rotuloCategoria = (c: string): string => (ROTULO as Record<string, string>)[c] ?? "Relato";

export const parsePreferencias = (v: unknown): PreferenciasAvisos | null => {
  if (typeof v !== "object" || v === null) return null;
  const p = v as Record<string, unknown>;
  if (typeof p.relatoNovo !== "boolean" || typeof p.resumoDiario !== "boolean") return null;
  return { relatoNovo: p.relatoNovo, resumoDiario: p.resumoDiario };
};

export async function lerPreferencias(db: Firestore, uid: string): Promise<PreferenciasAvisos> {
  const snap = await db.doc(`${COLECAO_AVISOS_ADMIN}/${uid}`).get();
  return parsePreferencias(snap.data()) ?? PREFERENCIAS_PADRAO;
}

export async function salvarPreferencias(db: Firestore, uid: string, prefs: PreferenciasAvisos): Promise<PreferenciasAvisos> {
  await db.doc(`${COLECAO_AVISOS_ADMIN}/${uid}`).set({ ...prefs, atualizadoEm: Date.now() });
  return prefs;
}

/** Administradores que ligaram o campo e continuam com a permissão `admin`. */
export async function destinatarios(db: Firestore, auth: Pick<Auth, "getUser">, campo: keyof PreferenciasAvisos): Promise<string[]> {
  const snap = await db.collection(COLECAO_AVISOS_ADMIN).where(campo, "==", true).limit(MAX_ADMINS).get();
  const uids = snap.docs.map((d) => d.id).filter((id) => /^[A-Za-z0-9]{1,128}$/.test(id));
  const conferidos = await Promise.all(uids.map((uid) => auth.getUser(uid).then((u) => (u.customClaims?.admin === true ? uid : null), () => null)));
  return conferidos.filter((u): u is string => u !== null);
}

export const avisoRelatoNovo = (relatoId: string, categoria: string, para: string[]): Aviso | null => {
  if (!para.length) return null;
  return {
    evento: "relato_novo", turmaId: "", recipientUids: para, dedupeUid: para[0], dedupeMs: 60 * 60_000,
    dedupeKey: `relato_novo_${relatoId.replace(/[^A-Za-z0-9]/g, "").slice(0, 40)}`,
    draft: { title: "Relato novo no Tugyn", body: `${rotuloCategoria(categoria)}. Abra o painel para responder.`, data: { tipo: "aviso_geral", turmaId: "" } },
  };
};

export const avisoResumo = (abertos: number, dia: string, para: string[]): Aviso | null => {
  if (!para.length || abertos <= 0) return null;
  return {
    evento: "relatos_resumo", turmaId: "", recipientUids: para, dedupeUid: para[0], dedupeMs: 20 * 60 * 60_000,
    dedupeKey: `relatos_resumo_${dia}`,
    draft: { title: "Relatos esperando resposta", body: abertos === 1 ? "1 relato está sem resposta no painel." : `${abertos} relatos estão sem resposta no painel.`, data: { tipo: "aviso_geral", turmaId: "" } },
  };
};

/** Depois de gravar o relato. Melhor esforço: nunca derruba o envio do relato. */
export async function avisarRelatoNovo(db: Firestore, auth: Pick<Auth, "getUser">, relatoId: string, categoria: string, enviar = enviarAviso): Promise<number> {
  try {
    const aviso = avisoRelatoNovo(relatoId, categoria, await destinatarios(db, auth, "relatoNovo"));
    if (!aviso) return 0;
    return (await enviar(db, aviso)).enviados;
  } catch (erro) {
    console.warn(JSON.stringify({ evt: "relato_aviso_admin_falhou", message: (erro as Error)?.message ?? "erro" }));
    return 0;
  }
}

/** Rotina diária: um resumo por dia, só se houver relato aberto e alguém tiver ligado. */
export async function enviarResumoRelatos(db: Firestore, auth: Pick<Auth, "getUser">, agora = Date.now(), enviar = enviarAviso): Promise<{ abertos: number; enviados: number }> {
  const abertos = (await db.collection(RELATOS).where("status", "==", "aberto").count().get()).data().count;
  if (!abertos) return { abertos, enviados: 0 };
  const dia = new Date(agora - 3 * 60 * 60_000).toISOString().slice(0, 10);
  const aviso = avisoResumo(abertos, dia, await destinatarios(db, auth, "resumoDiario"));
  if (!aviso) return { abertos, enviados: 0 };
  return { abertos, enviados: (await enviar(db, aviso)).enviados };
}

import type { Firestore } from "firebase-admin/firestore";
import { assinaApoiador } from "./apoiadorServidor";
import { enviarAviso, type Aviso } from "./pushEnvio";
import { novidadeLigadaNoServidor } from "./novidadesServidor";
import { isSafeUid } from "./validation";

/**
 * Financeiro da turma — lembretes de cobrança (fase 3). Rotina diária (10h de Brasília, `notifications-functions`):
 * com os interruptores "financeiro" e "financeiro-lembretes" ligados no painel (apoiadores ou todos), nas turmas com `financeiro/config.lembretes == true`
 * e financeiro ativo, avisa os mensalistas que ainda não pagaram o mês em 3 momentos: 2 dias antes do vencimento, no dia e
 * 3 dias depois. O campo `lembretes` é gravado pelo app, então o SERVIDOR confere no RevenueCat se o organizador assina
 * o Apoiador antes de mandar (uma consulta por organizador e execução; na dúvida, não manda). Um aviso por turma e
 * momento; a chave da fila (`pushDedupe`) não deixa repetir. Fora dos 3 momentos a turma custa só a leitura da config.
 */
export type MomentoLembrete = "antes" | "dia" | "depois";

type Dados = Record<string, unknown>;
const DIA_MS = 86_400_000;
/** Brasília fixo em UTC−3 (sem horário de verão). */
const BRT_MS = 3 * 3600_000;
const DEDUPE_MS = 7 * DIA_MS;
/** Turmas processadas ao mesmo tempo na rotina diária. */
const LOTE = 10;
const DESLOCAMENTO: Record<MomentoLembrete, number> = { antes: -2, dia: 0, depois: 3 };
const SEGURO = /[^A-Za-z0-9_-]/g;

const diaUTC = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
const isoDoDia = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const diaDeBrasilia = (ms: number): string => isoDoDia(ms - BRT_MS);

/** Data do vencimento ("AAAA-MM-DD") num mês "AAAA-MM". */
const vencimentoDoMes = (mes: string, dia: number): string => `${mes}-${String(dia).padStart(2, "0")}`;
const somarMes = (mes: string, n: number): string => {
  const [a, m] = mes.split("-").map(Number);
  const d = new Date(Date.UTC(a, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

/**
 * Qual lembrete sai hoje para um vencimento no dia `vencimentoDia` (1 a 28) de cada mês, e de qual mês é a mensalidade.
 * Olha o mês de hoje, o anterior e o seguinte: "2 dias antes" do dia 1 cai no mês anterior; "3 dias depois" do dia 28 cai
 * no seguinte. Null quando hoje não é nenhum dos 3 momentos.
 */
export function momentoDoLembrete(hoje: string, vencimentoDia: number): { momento: MomentoLembrete; mes: string } | null {
  if (!Number.isInteger(vencimentoDia) || vencimentoDia < 1 || vencimentoDia > 28) return null;
  const hojeMs = diaUTC(hoje);
  const mesHoje = hoje.slice(0, 7);
  for (const mes of [somarMes(mesHoje, -1), mesHoje, somarMes(mesHoje, 1)]) {
    const venc = diaUTC(vencimentoDoMes(mes, vencimentoDia));
    for (const momento of ["antes", "dia", "depois"] as const) {
      if (venc + DESLOCAMENTO[momento] * DIA_MS === hojeMs) return { momento, mes };
    }
  }
  return null;
}

type Termos = { mensalidade: number; vencimentoDia: number };
const termoValido = (t: unknown): t is Termos => {
  const x = t as Partial<Termos> | null;
  return Boolean(x) && Number.isInteger(x?.mensalidade) && (x?.mensalidade as number) >= 0 && (x?.mensalidade as number) <= 100_000
    && Number.isInteger(x?.vencimentoDia) && (x?.vencimentoDia as number) >= 1 && (x?.vencimentoDia as number) <= 28;
};

/**
 * Valor e vencimento de um mês: o primeiro registro de `termosAnteriores` (gravado pelo app ao mudar a configuração;
 * chave = último mês em que valeu) que cobre o mês; senão, a configuração atual. Mesma regra do app (dominio.ts).
 */
const termosDoMes = (cfg: Dados, mes: string): Termos | null => {
  const anteriores = cfg.termosAnteriores && typeof cfg.termosAnteriores === "object" ? (cfg.termosAnteriores as Record<string, unknown>) : {};
  const ate = Object.keys(anteriores).filter((m) => /^\d{4}-\d{2}$/.test(m) && m >= mes && termoValido(anteriores[m])).sort()[0];
  if (ate) return anteriores[ate] as Termos;
  const atual = { mensalidade: cfg.mensalidade, vencimentoDia: cfg.vencimentoDia };
  return termoValido(atual) ? atual : null;
};

/**
 * Qual lembrete sai hoje, já com o valor e o vencimento do mês da mensalidade (mudar a configuração no começo do mês não
 * troca o "3 dias depois" do mês passado). Null quando hoje não é nenhum dos 3 momentos.
 */
export function lembreteDoDia(hoje: string, cfg: Dados): ({ momento: MomentoLembrete; mes: string } & Termos) | null {
  const hojeMs = diaUTC(hoje);
  const mesHoje = hoje.slice(0, 7);
  for (const mes of [somarMes(mesHoje, -1), mesHoje, somarMes(mesHoje, 1)]) {
    const termos = termosDoMes(cfg, mes);
    if (!termos) continue;
    const venc = diaUTC(vencimentoDoMes(mes, termos.vencimentoDia));
    for (const momento of ["antes", "dia", "depois"] as const) {
      if (venc + DESLOCAMENTO[momento] * DIA_MS === hojeMs) return { momento, mes, mensalidade: termos.mensalidade, vencimentoDia: termos.vencimentoDia };
    }
  }
  return null;
}

const reais = (centavos: number): string => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(centavos / 100);
const curto = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Título e texto do aviso. `vencimento`: "DD/MM". */
export function textoDoLembrete(momento: MomentoLembrete, turmaNome: string, valor: number, vencimento: string): readonly [string, string] {
  const turma = curto(turmaNome, 50) || "sua turma";
  if (momento === "antes") return ["Mensalidade vence em 2 dias", `${turma}: a mensalidade de ${reais(valor)} vence dia ${vencimento}. Toque para ver a chave Pix.`];
  if (momento === "dia") return ["Mensalidade vence hoje", `${turma}: a mensalidade de ${reais(valor)} vence hoje (${vencimento}). Toque para ver a chave Pix.`];
  return ["Mensalidade em aberto", `${turma}: a mensalidade de ${reais(valor)} venceu dia ${vencimento} e ainda está em aberto. Toque para ver a chave Pix.`];
}

/** Um aviso por turma e momento, para todos os que devem. Null quando não sobra ninguém. Toque abre "Meus pagamentos". */
export function avisoDoLembrete(turmaId: string, mes: string, momento: MomentoLembrete, uids: readonly string[], titulo: string, texto: string): Aviso | null {
  const recipientUids = [...new Set(uids.filter(isSafeUid))].slice(0, 500);
  if (!recipientUids.length) return null;
  const dedupeKey = `fin_lembrete_${turmaId}_${mes}_${momento}`.replace(SEGURO, "_").slice(0, 400);
  return {
    evento: "financeiro_lembrete", turmaId, dedupeKey, dedupeMs: DEDUPE_MS, recipientUids, dedupeUid: recipientUids[0],
    draft: { title: titulo.slice(0, 80), body: texto.slice(0, 220), data: { tipo: "financeiro_lembrete", turmaId } },
  };
}

const centavos = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : 0);

export interface OpcoesLembretes {
  /** Interruptores do painel ("financeiro" e "financeiro-lembretes") ligados? */
  ligado?: () => Promise<boolean>;
  /** Assinatura do Apoiador do organizador: true, false ou null (não deu para saber). */
  assina?: (uid: string) => Promise<boolean | null>;
}

/** Rotina diária. Cada turma é independente: uma falha não impede as outras (o envio que falhar fica na fila). */
export async function lembretesFinanceiro(
  db: Firestore,
  agora = Date.now(),
  opcoes: OpcoesLembretes = {},
): Promise<{ turmas: number; avisos: number; pessoas: number; semAssinatura: number }> {
  const ligado = await (opcoes.ligado ?? (() => novidadeLigadaNoServidor(db, "financeiro", "financeiro-lembretes")))();
  if (!ligado) return { turmas: 0, avisos: 0, pessoas: 0, semAssinatura: 0 };
  const assina = opcoes.assina ?? ((uid: string) => assinaApoiador(uid, undefined, agora));
  const assinaturas = new Map<string, Promise<boolean | null>>();
  const confere = (uid: string) => {
    if (!assinaturas.has(uid)) assinaturas.set(uid, assina(uid).catch(() => null));
    return assinaturas.get(uid) as Promise<boolean | null>;
  };
  const hoje = diaDeBrasilia(agora);
  const configs = await db.collectionGroup("financeiro").where("lembretes", "==", true).get();
  // Só as turmas com lembrete hoje seguem (o resto custou só a leitura da config).
  const doDia = configs.docs.flatMap((c) => {
    const turmaRef = c.ref.parent.parent;
    if (c.id !== "config" || !turmaRef || turmaRef.parent.id !== "turmas") return [];
    const cfg = (c.data() ?? {}) as Dados;
    if (cfg.ativo !== true) return [];
    const quando = lembreteDoDia(hoje, cfg);
    return quando ? [{ turmaRef, cfg, quando }] : [];
  });
  let avisos = 0, pessoas = 0, semAssinatura = 0;
  const processar = async ({ turmaRef, cfg, quando }: (typeof doDia)[number]): Promise<void> => {
    try {
      const turmaSnap = await turmaRef.get();
      const turma = (turmaSnap.exists ? turmaSnap.data() ?? {} : null) as Dados | null;
      if (!turma || turma.status === "encerrada" || turma.ativo === false || turma.encerradaPor === "moderacao") return;
      if (!isSafeUid(turma.creatorId) || (await confere(turma.creatorId)) !== true) {
        semAssinatura++;
        return;
      }
      const membros = new Set((Array.isArray(turma.participantes) ? turma.participantes : []).filter(isSafeUid));
      const [mensalistas, pagas] = await Promise.all([
        db.collection(`turmas/${turmaRef.id}/financeiroMembros`).where("tipo", "==", "mensalista").get(),
        db.collection(`turmas/${turmaRef.id}/mensalidades`).where("mes", "==", quando.mes).where("pago", "==", true).get(),
      ]);
      const pagou = new Set(pagas.docs.map((m) => (m.data() ?? {}).participanteId));
      const devem = mensalistas.docs.map((m) => m.id).filter((uid) => membros.has(uid) && uid !== turma.creatorId && !pagou.has(uid));
      const [dd, mm] = [vencimentoDoMes(quando.mes, quando.vencimentoDia).slice(8, 10), quando.mes.slice(5, 7)];
      const [titulo, texto] = textoDoLembrete(quando.momento, curto(turma.nome, 50), quando.mensalidade, `${dd}/${mm}`);
      const aviso = avisoDoLembrete(turmaRef.id, quando.mes, quando.momento, devem, titulo, texto);
      if (!aviso) return;
      avisos++;
      pessoas += aviso.recipientUids.length;
      await enviarAviso(db, aviso);
    } catch (erro) {
      console.warn("[financeiro] lembrete fica para a fila:", (erro as Error)?.message ?? "erro");
    }
  };
  // Lotes paralelos: cada turma pode esperar o RevenueCat (até 8 s) e o envio do push.
  for (let i = 0; i < doDia.length; i += LOTE) await Promise.all(doDia.slice(i, i + LOTE).map(processar));
  const turmas = doDia.length;
  return { turmas, avisos, pessoas, semAssinatura };
}

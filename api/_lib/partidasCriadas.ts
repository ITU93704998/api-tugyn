/**
 * Contador de partidas criadas (botão "Criar partida" do app), para o painel › Estatísticas. Parte PURA: validação do que o app
 * envia, onde gravar e o resumo que o painel mostra. Quem grava é `api/ad-events.ts`; quem lê é `adminUsuarios.ts`.
 *
 * Privacidade: o app envia só "dia X, N partidas criadas". Nada de usuário, aparelho, turma ou localização.
 * Armazenamento: um documento por mês em `metricasPartidas/{AAAA-MM}` com `dias: { "01": n, "02": n, ... }` (cada envio é
 * 1 escrita por mês presente no envio; o painel lê 4 documentos para os últimos 90 dias). Os meses mais antigos que isso são
 * apagados pela rotina diária (`api/desafios.ts`) e também quando o painel calcula as estatísticas.
 *
 * Limites conhecidos (é uma contagem ESTIMADA, como a dos anúncios): o teto de 500 é por dia EM CADA ENVIO, não um total diário
 * (o limite de envios por rede reduz, mas não impede, que alguém infle o número); e um envio cuja resposta se perca é repetido
 * pelo app e pode ser somado duas vezes (o incremento não tem controle de repetição).
 */
import { FieldPath, type Firestore } from "firebase-admin/firestore";

export const COLECAO_PARTIDAS_CRIADAS = "metricasPartidas";
/** Dias que o app pode guardar sem rede antes de enviar (o resto é ignorado). */
export const DIAS_ACEITOS = 35;
/** Máximo de dias diferentes num envio e de partidas por dia num envio. */
export const MAX_DIAS_POR_ENVIO = 40;
export const MAX_POR_DIA = 500;
/** Janela do painel. */
export const DIAS_NO_PAINEL = 90;

const DIA_MS = 86_400_000;
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "AAAA-MM-DD" no fuso de Brasília. */
export const diaEmBrasilia = (ms: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

/** Os `n` dias (Brasília) que terminam hoje, do mais antigo para hoje. */
export const ultimosDias = (agora: number, n: number): string[] => {
  const dias: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const dia = diaEmBrasilia(agora - i * DIA_MS);
    if (dias[dias.length - 1] !== dia) dias.push(dia);
  }
  return dias;
};

/** Mês "AAAA-MM" deslocado `delta` meses a partir do mês de `dia`. */
export const mesDeslocado = (dia: string, delta: number): string => {
  const [ano, mes] = dia.split("-").map(Number);
  const total = ano * 12 + (mes - 1) + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
};

/** Meses a ler (o atual e os 3 anteriores cobrem os 90 dias); os anteriores a eles são apagados. */
export const mesesParaLer = (agora: number): string[] => {
  const hoje = diaEmBrasilia(agora);
  return [0, -1, -2, -3].map((d) => mesDeslocado(hoje, d));
};

/**
 * Apaga os meses anteriores aos 4 que o painel usa (qualquer um, mesmo se a rotina ficou dias sem rodar). Lê só os documentos
 * velhos que existirem (até 24 por vez). Devolve quantos apagou.
 */
export async function limparPartidasCriadasAntigas(db: Firestore, agora: number): Promise<number> {
  const maisAntigoMantido = mesesParaLer(agora)[3];
  const velhos = await db.collection(COLECAO_PARTIDAS_CRIADAS).where(FieldPath.documentId(), "<", maisAntigoMantido).limit(24).get();
  if (velhos.empty) return 0;
  const batch = db.batch();
  velhos.docs.forEach((d) => batch.delete(d.ref));
  await batch.commit();
  return velhos.size;
}

export type ParsePartidas = { ok: true; dias: Array<{ dia: string; total: number }> } | { ok: false; error: string };

/**
 * Valida `{ "AAAA-MM-DD": n }`. Formato errado recusa o envio inteiro; dia fora da janela (futuro ou mais de 35 dias atrás,
 * pelo relógio do SERVIDOR) é só ignorado, para o app poder descartar sobras velhas sem ficar preso.
 */
export const parsePartidasCriadas = (valor: unknown, agora: number): ParsePartidas => {
  if (typeof valor !== "object" || valor === null || Array.isArray(valor)) return { ok: false, error: "Contagem de partidas inválida." };
  const entradas = Object.entries(valor as Record<string, unknown>);
  if (entradas.length === 0 || entradas.length > MAX_DIAS_POR_ENVIO) return { ok: false, error: "Contagem de partidas inválida." };
  const validos = new Set(ultimosDias(agora, DIAS_ACEITOS + 1));
  const dias: Array<{ dia: string; total: number }> = [];
  for (const [dia, total] of entradas) {
    if (!DIA_RE.test(dia)) return { ok: false, error: "Dia inválido." };
    if (typeof total !== "number" || !Number.isInteger(total) || total < 1 || total > MAX_POR_DIA) return { ok: false, error: "Contagem inválida." };
    if (validos.has(dia)) dias.push({ dia, total });
  }
  return { ok: true, dias };
};

export interface PartidasCriadas {
  hoje: number;
  semana: number;
  mes: number;
  tresMeses: number;
  /** Os últimos 90 dias (Brasília), do mais antigo para hoje. */
  porDia: Array<{ dia: string; total: number }>;
}

const contagem = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Junta os documentos mensais (`{ "AAAA-MM": { dias: {...} } }`) no resumo do painel. Semana = 7 dias, mês = 30 dias. */
export const resumirPartidasCriadas = (meses: Record<string, unknown>, agora: number): PartidasCriadas => {
  const porDia = ultimosDias(agora, DIAS_NO_PAINEL).map((dia) => {
    const doc = meses[dia.slice(0, 7)] as { dias?: Record<string, unknown> } | undefined;
    return { dia, total: contagem(doc?.dias?.[dia.slice(8)]) };
  });
  const soma = (n: number) => porDia.slice(-n).reduce((s, p) => s + p.total, 0);
  return { hoje: soma(1), semana: soma(7), mes: soma(30), tresMeses: soma(porDia.length), porDia };
};

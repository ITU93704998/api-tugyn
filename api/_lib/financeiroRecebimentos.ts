import { isSafeUid } from "./validation";

/**
 * Financeiro da turma: o que foi recebido numa partida (diárias, convidados e mensalidades pagas no dia).
 *
 * O app manda a lista junto com o envio da partida (`recebimentos`); o servidor valida aqui e grava em
 * `turmas/{t}/recebimentosPartida/{partidaId}` na mesma transação do envio (ver `partidaEnvio.ts`). Sem o campo
 * (app antigo ou partida sem financeiro), o envio funciona exatamente como antes.
 *
 * Valores em centavos inteiros. O Tugyn não recebe dinheiro: isto só registra o que o organizador recebeu.
 */
export type TipoRecebimento = "diaria" | "convidado" | "mensalidade";
export type FormaRecebimento = "pix" | "dinheiro" | "cartao";

export interface Recebimento {
  participanteId: string | null;
  nome: string;
  tipo: TipoRecebimento;
  mes: string | null;
  valor: number;
  forma: FormaRecebimento;
}

export const MAX_RECEBIMENTOS = 60;
export const MAX_VALOR_RECEBIMENTO = 100_000;

const TIPOS: readonly TipoRecebimento[] = ["diaria", "convidado", "mensalidade"];
const FORMAS: readonly FormaRecebimento[] = ["pix", "dinheiro", "cartao"];
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;

type Resultado = { ok: true; value: Recebimento[] | null } | { ok: false; error: string };

const item = (v: unknown, i: number): Recebimento | string => {
  if (!v || typeof v !== "object") return `Recebimento ${i + 1} inválido.`;
  const d = v as Record<string, unknown>;
  const tipo = d.tipo as TipoRecebimento;
  const forma = d.forma as FormaRecebimento;
  if (!TIPOS.includes(tipo)) return `Recebimento ${i + 1}: tipo inválido.`;
  if (!FORMAS.includes(forma)) return `Recebimento ${i + 1}: forma de pagamento inválida.`;
  if (typeof d.valor !== "number" || !Number.isInteger(d.valor) || d.valor < 0 || d.valor > MAX_VALOR_RECEBIMENTO) {
    return `Recebimento ${i + 1}: valor inválido.`;
  }
  const participanteId = d.participanteId === null || d.participanteId === undefined ? null : d.participanteId;
  if (participanteId !== null && !isSafeUid(participanteId)) return `Recebimento ${i + 1}: membro inválido.`;
  if (tipo !== "convidado" && participanteId === null) return `Recebimento ${i + 1}: falta o membro.`;
  const mes = typeof d.mes === "string" ? d.mes : null;
  if (tipo === "mensalidade" && (mes === null || !MES.test(mes))) return `Recebimento ${i + 1}: mês inválido.`;
  return {
    participanteId,
    nome: typeof d.nome === "string" ? d.nome.trim().slice(0, 60) : "",
    tipo,
    mes: tipo === "mensalidade" ? mes : null,
    valor: d.valor,
    forma,
  };
};

/** Corpo do envio → recebimentos validados. `undefined`/`null` = não informado (app antigo): `value: null`. */
export const parseRecebimentos = (v: unknown): Resultado => {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (!Array.isArray(v)) return { ok: false, error: "Recebimentos inválidos." };
  if (v.length > MAX_RECEBIMENTOS) return { ok: false, error: `No máximo ${MAX_RECEBIMENTOS} recebimentos por partida.` };
  const lista: Recebimento[] = [];
  for (let i = 0; i < v.length; i++) {
    const r = item(v[i], i);
    if (typeof r === "string") return { ok: false, error: r };
    lista.push(r);
  }
  return { ok: true, value: lista };
};

const chave = (r: Recebimento): string => [r.tipo, r.participanteId ?? "", r.nome, r.mes ?? "", r.valor, r.forma].join("|");

/** Assinatura estável (independe da ordem): reenvio com os mesmos recebimentos não muda nada. */
export const assinaturaRecebimentos = (r: Recebimento[]): string => JSON.stringify(r.map(chave).sort());

/** As mensalidades pagas no dia da partida (só os itens de mensalidade, com membro e mês). */
export const mensalidadesDaPartida = (
  r: Recebimento[],
): Array<{ participanteId: string; mes: string; valor: number; forma: FormaRecebimento }> =>
  r.flatMap((x) =>
    x.tipo === "mensalidade" && x.participanteId && x.mes
      ? [{ participanteId: x.participanteId, mes: x.mes, valor: x.valor, forma: x.forma }]
      : [],
  );

export interface ContextoRecebimentos {
  /** Valores da turma na hora do envio (`financeiro/config`). */
  config: { mensalidade: number; diaria: number; convidado: number };
  /** Membros da turma (participantes e organizador). */
  membros: Set<string>;
  /** Membros com tipo "mensalista" agora. */
  mensalistas: Set<string>;
  /** Mês da partida ("AAAA-MM", pelo dia do jogo em Brasília). */
  mes: string;
  /** Recebimentos já gravados desta partida (reenvio). */
  antes: Recebimento[];
}

/**
 * O servidor não confia nos valores do app: cada item recebe o valor da configuração da turma (ou, num reenvio, o valor
 * que já estava gravado para o mesmo item, para uma mudança de preço não reescrever partidas antigas), a mensalidade é
 * sempre do mês da partida e só de quem é mensalista (de quem não é, vira diária), e diária ou mensalidade de quem não é
 * da turma sai da lista.
 */
export const normalizarRecebimentos = (itens: Recebimento[], ctx: ContextoRecebimentos): Recebimento[] => {
  const valorAntes = (tipo: TipoRecebimento, r: Recebimento): number | undefined =>
    ctx.antes.find((a) => a.tipo === tipo && (tipo === "convidado" ? a.participanteId === null && a.nome === r.nome : a.participanteId === r.participanteId))?.valor;
  return itens.flatMap((r): Recebimento[] => {
    if (r.tipo === "convidado") {
      return [{ ...r, participanteId: null, mes: null, valor: valorAntes("convidado", r) ?? ctx.config.convidado }];
    }
    if (!r.participanteId || !ctx.membros.has(r.participanteId)) return [];
    const tipo: TipoRecebimento = r.tipo === "mensalidade" && ctx.mensalistas.has(r.participanteId) ? "mensalidade" : "diaria";
    const padrao = tipo === "mensalidade" ? ctx.config.mensalidade : ctx.config.diaria;
    return [{ ...r, tipo, mes: tipo === "mensalidade" ? ctx.mes : null, valor: valorAntes(tipo, r) ?? padrao }];
  });
};

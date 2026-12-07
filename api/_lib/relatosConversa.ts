import type { Firestore } from "firebase-admin/firestore";
import { FieldValue } from "firebase-admin/firestore";
import type { Auth } from "firebase-admin/auth";
import { enviarAviso, type Aviso } from "./pushEnvio";
import { RELATOS, type Categoria, type StatusRelato } from "./relatos";
import { destinatarios } from "./relatosAvisos";
import { funcaoLigadaConfiavel } from "./sistema";
import { compareVersions } from "./version";

/**
 * Relatos com resposta DENTRO do app (Configurações › Meus relatos), ligado e desligado no painel
 * (Saúde do sistema › interruptor "Resposta dos relatos no app", `sistema/config.funcoes.relatosNoApp`, desligado por padrão).
 *
 * - A equipe responde pelo painel com "Enviar no app": a resposta entra em `respostas` (canal "app") e vai um push para a
 *   pessoa ("O suporte respondeu seu relato"), cujo toque abre a conversa. Só para relatos enviados do app 6.6 ou mais novo
 *   (quem tem versão antiga não tem a tela: o painel oferece o e-mail).
 * - A pessoa lê os PRÓPRIOS relatos, responde de volta (o relato volta a "aberto" e os administradores com aviso ligado
 *   recebem push) ou marca "Resolveu".
 * Tudo pelo servidor: as regras do Firestore continuam negando `relatos` ao app.
 */

export const VERSAO_MINIMA_APP = "6.6";
export const MEUS_RELATOS_MAX = 30;
/** Mensagens numa conversa (equipe + usuário). */
export const MENSAGENS_MAX = 40;
export const MENSAGEM_USUARIO_MAX = 2000;
/** Respostas do usuário por conta a cada 24 h (fora o limite de relatos novos). */
export const RESPOSTAS_USUARIO_POR_DIA = 20;
/**
 * Cota das respostas: um documento por conta (`relatosCota/{uid}`: uid, inicio, n), contado NA MESMA transação que
 * grava a mensagem e reconhece o reenvio. Assim duas tentativas simultâneas da mesma mensagem contam uma vez só.
 * Apagado com a conta (exclusaoContaJob, campo uid). O app não lê nem grava (regras: tudo negado fora do listado).
 */
export const COTA_RESPOSTAS = "relatosCota";
export const JANELA_COTA_MS = 24 * 60 * 60_000;
/**
 * Início da janela um pouco "no futuro" é normal (outra tentativa começou depois e gravou antes; relógios de servidores
 * diferentes): continua valendo. Só um início muito à frente (dado estranho) reinicia a janela.
 */
export const TOLERANCIA_RELOGIO_MS = 10 * 60_000;

/**
 * A janela da cota ainda vale? Tipos estritos (sem conversão: "8" não vale) e `n` inteiro de 0 ao limite.
 * Qualquer coisa fora disso é dado estranho: a janela recomeça em vez de bloquear a pessoa por até 24 h.
 */
export const janelaDaCotaValida = (inicio: unknown, n: unknown, agora: number): inicio is number =>
  typeof inicio === "number" && Number.isSafeInteger(inicio) && inicio > 0
  && typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= RESPOSTAS_USUARIO_POR_DIA
  && inicio - agora <= TOLERANCIA_RELOGIO_MS && agora - inicio < JANELA_COTA_MS;

type Dados = Record<string, unknown>;
const txt = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const ms = (v: unknown): number => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v && typeof v === "object" && typeof (v as { toMillis?: unknown }).toMillis === "function") return (v as { toMillis(): number }).toMillis();
  return 0;
};

export const appSuportaResposta = (versao: unknown): boolean =>
  typeof versao === "string" && /^\d+(\.\d+){0,2}$/.test(versao) && compareVersions(versao, VERSAO_MINIMA_APP) >= 0;

/** Interruptor do painel. Leitura falhou: considera desligado (sem certeza, o painel oferece o e-mail). */
export const respostaNoAppLigada = async (db: Firestore): Promise<boolean> => (await funcaoLigadaConfiavel(db, "relatosNoApp")) === true;

export interface MensagemDaConversa { texto: string; em: number; autor: "equipe" | "usuario" }
export interface MeuRelato {
  id: string;
  categoria: Categoria;
  texto: string;
  status: StatusRelato;
  criadoEm: number;
  atualizadoEm: number;
  mensagens: MensagemDaConversa[];
}

/** Mensagens que a PESSOA vê: o texto, a hora e quem escreveu (nunca qual administrador nem a nota interna). */
export const mensagensParaUsuario = (v: unknown): MensagemDaConversa[] =>
  Array.isArray(v)
    ? v
        .filter((r): r is Dados => typeof r === "object" && r !== null)
        .slice(-MENSAGENS_MAX)
        .map((r) => ({ texto: txt(r.texto, MENSAGEM_USUARIO_MAX), em: ms(r.em), autor: r.autor === "usuario" ? ("usuario" as const) : ("equipe" as const) }))
        .filter((m) => m.texto.length > 0)
    : [];

const CATEGORIAS_OK = ["erro", "duvida", "sugestao", "conta", "outro"];
const STATUS_OK = ["aberto", "respondido", "resolvido"];

export const meuRelatoDe = (id: string, d: Dados): MeuRelato => ({
  id,
  categoria: (CATEGORIAS_OK.includes(String(d.categoria)) ? d.categoria : "outro") as Categoria,
  texto: txt(d.texto, 2000),
  status: (STATUS_OK.includes(String(d.status)) ? d.status : "aberto") as StatusRelato,
  criadoEm: ms(d.criadoEm),
  atualizadoEm: ms(d.atualizadoEm),
  mensagens: mensagensParaUsuario(d.respostas),
});

/** Sem o índice (uid + criadoEm) a consulta ordenada falha com FAILED_PRECONDITION (código 9). */
const semIndice = (erro: unknown): boolean => {
  const code = (erro as { code?: unknown })?.code;
  return code === 9 || code === "failed-precondition" || /FAILED_PRECONDITION|requires an index/i.test(String((erro as Error)?.message ?? ""));
};
/** Só no caso raro de o índice ainda não existir: lê até este tanto e ordena aqui. */
const LEITURA_SEM_INDICE = 200;

/**
 * Os relatos da própria conta, dos MAIS RECENTES para os mais antigos: a ordem e o limite são do servidor (índice
 * `relatos` uid + criadoEm desc), então nunca some um relato novo. `maisAntigos`: há mais relatos além dos mostrados.
 */
export async function listarMeusRelatos(db: Firestore, uid: string): Promise<{ relatos: MeuRelato[]; maisAntigos: boolean }> {
  const base = db.collection(RELATOS).where("uid", "==", uid);
  let docs: { id: string; data(): unknown }[];
  try {
    docs = (await base.orderBy("criadoEm", "desc").limit(MEUS_RELATOS_MAX + 1).get()).docs;
  } catch (erro) {
    if (!semIndice(erro)) throw erro;
    console.warn(JSON.stringify({ evt: "meus_relatos_sem_indice" }));
    docs = (await base.limit(LEITURA_SEM_INDICE).get()).docs;
  }
  const todos = docs.map((d) => meuRelatoDe(d.id, d.data() as Dados)).sort((a, b) => b.criadoEm - a.criadoEm);
  // Sem índice e a leitura bateu no teto: pode haver relatos (até mais novos) fora dela; a tela avisa que não é a lista toda.
  const leituraCortada = docs.length >= LEITURA_SEM_INDICE;
  return { relatos: todos.slice(0, MEUS_RELATOS_MAX), maisAntigos: todos.length > MEUS_RELATOS_MAX || leituraCortada };
}

export class RecusaConversa extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Texto da mensagem: sem caracteres de controle, mantém quebras de linha, de 2 a 2000. */
export const parseMensagem = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const limpo = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return limpo.length >= 2 && limpo.length <= MENSAGEM_USUARIO_MAX ? limpo : null;
};

/**
 * Identificador da mensagem, gerado pelo app uma vez por mensagem e REPETIDO nas novas tentativas: se a primeira foi
 * gravada mas a resposta se perdeu (rede caiu), a repetição é reconhecida e não duplica nem gasta a cota de novo.
 */
export const ID_MENSAGEM = /^[A-Za-z0-9_-]{8,40}$/;
export const parseIdMensagem = (v: unknown): string | null => (typeof v === "string" && ID_MENSAGEM.test(v) ? v : null);

const temMensagem = (respostas: unknown, idMensagem: string): boolean =>
  Array.isArray(respostas) && respostas.some((r) => typeof r === "object" && r !== null && (r as Dados).idMensagem === idMensagem && (r as Dados).autor === "usuario");

/** Novidade do painel: conversa "aguardando o suporte" (limite de mensagens seguidas e um aviso por sequência). */
export const NOVIDADE_RELATOS_ESPERA = "relatos-espera";
/** Mensagens seguidas do usuário sem resposta da equipe (contando a que abriu o relato). */
export const MAX_SEGUIDAS_USUARIO = 3;
export const MENSAGEM_AGUARDE_SUPORTE = "Já recebemos suas mensagens. Aguarde a resposta do suporte.";

/**
 * Quantas mensagens do usuário estão no fim da conversa, sem resposta da equipe depois. Sem nenhuma mensagem da equipe,
 * a mensagem que abriu o relato também conta (ela já avisou os administradores).
 */
export const mensagensSeguidasDoUsuario = (respostas: unknown): number => {
  const lista = Array.isArray(respostas) ? respostas : [];
  let n = 0;
  for (let i = lista.length - 1; i >= 0; i--) {
    const r = lista[i] as { autor?: unknown } | null;
    if (r && typeof r === "object" && r.autor === "usuario") n++;
    else return n;
  }
  return n + 1;
};

/**
 * A pessoa responde a equipe: entra na conversa e o relato volta a "aberto". Só o dono do relato.
 * `nova`: false quando o mesmo `idMensagem` já estava gravado (reenvio): nada muda, não gasta a cota e não avisa de novo.
 * Reenvio, cota e gravação acontecem na MESMA transação: tentativas simultâneas são serializadas pelo Firestore.
 * `limitarSeguidas` (novidade "relatos-espera"): recusa a partir de `MAX_SEGUIDAS_USUARIO` mensagens seguidas sem resposta.
 * `primeiraDaSequencia`: a mensagem anterior era da equipe (só essa avisa os administradores, com a novidade ligada).
 */
export async function responderComoUsuario(
  db: Firestore, uid: string, id: string, texto: string, idMensagem: string, agoraFixo?: number, opcoes: { limitarSeguidas?: boolean } = {},
): Promise<{ relato: MeuRelato; nova: boolean; primeiraDaSequencia: boolean }> {
  const ref = db.doc(`${RELATOS}/${id}`);
  const cotaRef = db.doc(`${COTA_RESPOSTAS}/${uid}`);
  let primeiraDaSequencia = false;
  const nova = await db.runTransaction(async (tx) => {
    // O horário é lido a CADA tentativa da transação (ela pode ser repetida bem depois da chamada).
    const agora = agoraFixo ?? Date.now();
    const [snap, cota] = await Promise.all([tx.get(ref), tx.get(cotaRef)]);
    if (!snap.exists || snap.get("uid") !== uid) throw new RecusaConversa(404, "Relato não encontrado.");
    if (temMensagem(snap.get("respostas"), idMensagem)) return false;
    const respostas = Array.isArray(snap.get("respostas")) ? (snap.get("respostas") as unknown[]) : [];
    if (respostas.length >= MENSAGENS_MAX) throw new RecusaConversa(409, "Esta conversa ficou longa demais. Envie um relato novo em Configurações.");
    const seguidas = mensagensSeguidasDoUsuario(respostas);
    if (opcoes.limitarSeguidas && seguidas >= MAX_SEGUIDAS_USUARIO) throw new RecusaConversa(429, MENSAGEM_AGUARDE_SUPORTE);
    primeiraDaSequencia = seguidas === 0;
    const inicio: unknown = cota.exists ? cota.get("inicio") : undefined;
    const n: unknown = cota.exists ? cota.get("n") : undefined;
    const janelaValida = janelaDaCotaValida(inicio, n, agora);
    const usadas = janelaValida ? (n as number) : 0;
    if (usadas >= RESPOSTAS_USUARIO_POR_DIA) throw new RecusaConversa(429, "Você enviou muitas mensagens hoje. Tente de novo amanhã.");
    tx.set(cotaRef, { uid, inicio: janelaValida ? (inicio as number) : agora, n: usadas + 1 });
    tx.update(ref, {
      respostas: FieldValue.arrayUnion({ texto, em: agora, por: "", canal: "app", autor: "usuario", idMensagem }),
      status: "aberto",
      atualizadoEm: FieldValue.serverTimestamp(),
    });
    return true;
  });
  const depois = await ref.get();
  return { relato: meuRelatoDe(id, depois.data() as Dados), nova, primeiraDaSequencia: nova && primeiraDaSequencia };
}

/** "Resolveu? Sim": a pessoa encerra o relato. */
export async function marcarResolvidoPeloUsuario(db: Firestore, uid: string, id: string): Promise<MeuRelato> {
  const ref = db.doc(`${RELATOS}/${id}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("uid") !== uid) throw new RecusaConversa(404, "Relato não encontrado.");
    tx.update(ref, { status: "resolvido", resolvidoPeloUsuarioEm: FieldValue.serverTimestamp(), atualizadoEm: FieldValue.serverTimestamp() });
  });
  const depois = await ref.get();
  return meuRelatoDe(id, depois.data() as Dados);
}

const idLimpo = (id: string) => id.replace(/[^A-Za-z0-9]/g, "").slice(0, 40);

/** Push para a pessoa: "O suporte respondeu seu relato". Nunca leva o texto da resposta. */
export const avisoRespostaDaEquipe = (uid: string, relatoId: string, numero: number): Aviso => ({
  evento: "relato_resposta", turmaId: "", recipientUids: [uid], dedupeUid: uid, dedupeMs: 24 * 60 * 60_000,
  dedupeKey: `relato_resp_${idLimpo(relatoId)}_${numero}`,
  draft: { title: "O suporte respondeu seu relato", body: "Toque para ler a resposta.", data: { tipo: "relato_resposta", turmaId: "", relatoId } },
});

/** Push para os administradores que ligaram o aviso: a pessoa respondeu. Sem o texto nem quem é. */
export const avisoRespostaDoUsuario = (relatoId: string, numero: number, para: string[]): Aviso | null => {
  if (!para.length) return null;
  return {
    evento: "relato_resposta_usuario", turmaId: "", recipientUids: para, dedupeUid: para[0], dedupeMs: 60 * 60_000,
    dedupeKey: `relato_volta_${idLimpo(relatoId)}_${numero}`,
    draft: { title: "Resposta num relato do Tugyn", body: "O usuário respondeu. Abra o painel para ver.", data: { tipo: "aviso_geral", turmaId: "" } },
  };
};

/** Melhor esforço: a mensagem já está salva. */
export async function avisarUsuario(db: Firestore, uid: string, relatoId: string, numero: number, enviar = enviarAviso): Promise<boolean> {
  try {
    return (await enviar(db, avisoRespostaDaEquipe(uid, relatoId, numero))).enviados > 0;
  } catch (erro) {
    console.warn(JSON.stringify({ evt: "relato_aviso_usuario_falhou", message: (erro as Error)?.message ?? "erro" }));
    return false;
  }
}

export async function avisarAdminsDaResposta(db: Firestore, auth: Pick<Auth, "getUser">, relatoId: string, numero: number, enviar = enviarAviso): Promise<void> {
  try {
    const aviso = avisoRespostaDoUsuario(relatoId, numero, await destinatarios(db, auth, "relatoNovo"));
    if (aviso) await enviar(db, aviso);
  } catch (erro) {
    console.warn(JSON.stringify({ evt: "relato_aviso_admin_resposta_falhou", message: (erro as Error)?.message ?? "erro" }));
  }
}

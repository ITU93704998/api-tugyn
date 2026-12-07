import type { VercelRequest, VercelResponse } from "@vercel/node";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { verificarAppCheck } from "./appCheck";
import { getFirebaseApp, requireUser } from "./auth";
import { dentroDoLimite } from "./rateLimit";
import { versaoDoPedido } from "./sistema";
import { getAuth } from "firebase-admin/auth";
import { avisarRelatoNovo } from "./relatosAvisos";
import { FUNCAO_DESLIGADA } from "./sistema";
import {
  NOVIDADE_RELATOS_ESPERA, RecusaConversa, avisarAdminsDaResposta, listarMeusRelatos, marcarResolvidoPeloUsuario, parseIdMensagem,
  parseMensagem, respostaNoAppLigada, responderComoUsuario,
} from "./relatosConversa";
import { novidadeLigadaNoServidor } from "./novidadesServidor";

const ID_RELATO = /^[A-Za-z0-9]{1,64}$/;

/**
 * Meus relatos (app 6.6+), mesmo endereço com `acao`: "listar" | "responder" { id, texto, idMensagem } | "resolver" { id }.
 * Só funciona com o interruptor do painel ligado; desligado, responde 503 com a mensagem (o app esconde a tela).
 */
async function handleConversa(req: VercelRequest, res: VercelResponse, uid: string, acao: string) {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const db = getFirestore(getFirebaseApp());
    if (!(await respostaNoAppLigada(db))) return res.status(503).json({ error: FUNCAO_DESLIGADA.relatosNoApp, code: "funcao_desligada" });
    if (acao === "listar") return res.status(200).json(await listarMeusRelatos(db, uid));
    const id = typeof body.id === "string" && ID_RELATO.test(body.id) ? body.id : null;
    if (!id) return res.status(400).json({ error: "Relato inválido." });
    if (acao === "resolver") return res.status(200).json({ relato: await marcarResolvidoPeloUsuario(db, uid, id) });
    if (acao === "responder") {
      const texto = parseMensagem(body.texto);
      if (!texto) return res.status(400).json({ error: "Escreva a mensagem (de 2 a 2000 caracteres)." });
      const idMensagem = parseIdMensagem(body.idMensagem);
      if (!idMensagem) return res.status(400).json({ error: "Atualize o app para responder." });
      // Reenvio, cota (20 a cada 24 h) e gravação na mesma transação: reenvio devolve o relato sem gastar a cota de novo.
      // Novidade "relatos-espera": no máximo 3 mensagens seguidas sem resposta e um aviso por sequência (as seguintes não avisam).
      const espera = await novidadeLigadaNoServidor(db, NOVIDADE_RELATOS_ESPERA);
      const { relato, nova, primeiraDaSequencia } = await responderComoUsuario(db, uid, id, texto, idMensagem, undefined, { limitarSeguidas: espera });
      if (nova && (!espera || primeiraDaSequencia)) await avisarAdminsDaResposta(db, getAuth(getFirebaseApp()), id, relato.mensagens.length);
      return res.status(200).json({ relato });
    }
    return res.status(400).json({ error: "Ação inválida." });
  } catch (erro) {
    if (erro instanceof RecusaConversa) return res.status(erro.status).json({ error: erro.message });
    console.error(JSON.stringify({ evt: "relato_conversa_falhou", acao: acao.slice(0, 12), message: (erro as Error)?.message ?? String(erro) }));
    return res.status(503).json({ error: "Não foi possível concluir agora. Tente novamente." });
  }
}

/**
 * Relatos de problema enviados pelo app (Configurações › Relatar um problema): POST /api/version?resource=relato.
 *
 * `relatos/{id}` = { uid, categoria, texto, versao, plataforma, sistema, modelo, status, nota, criadoEm, atualizadoEm,
 *                    atualizadoPor?, erroOnde?, erroSentryId? }. Só o servidor lê e grava (as regras do Firestore negam ao app).
 * `erroOnde`/`erroSentryId`: quando o relato nasce do botão "Relatar problema" de uma mensagem de erro, o app manda onde
 * aconteceu (ex.: "turmas:approve") e o código do evento no Sentry, para a equipe abrir o erro exato. Nada pessoal.
 * `respostas` (lista, até 20) guarda o que a equipe respondeu pelo painel: { texto, em, por, canal: "email" }.
 * A equipe trata na Caixa de relatos do painel (`adminSuporte.ts`) e responde por e-mail; os administradores que ligaram o
 * aviso recebem push a cada relato novo (`relatosAvisos.ts`). Os relatos de uma conta são
 * apagados junto com ela (`exclusaoContaJob.ts`, campo `uid`).
 */

export const RELATOS = "relatos";
export const CATEGORIAS = ["erro", "duvida", "sugestao", "conta", "outro"] as const;
export type Categoria = (typeof CATEGORIAS)[number];
export const STATUS_RELATO = ["aberto", "respondido", "resolvido"] as const;
export type StatusRelato = (typeof STATUS_RELATO)[number];
export const TEXTO_MIN = 10;
export const TEXTO_MAX = 2000;
/** Por conta: no máximo 5 relatos a cada 24 h. */
export const RELATOS_POR_DIA = 5;

export interface RelatoEnviado {
  categoria: Categoria;
  texto: string;
  sistema: string;
  modelo: string;
  erroOnde?: string;
  erroSentryId?: string;
}

/** Onde o erro aconteceu (tag "scope" do Sentry) e o id do evento (32 hexadecimais). Inválido é ignorado, não recusa o relato. */
export const ONDE_ERRO = /^[A-Za-z0-9:_.-]{1,60}$/;
export const SENTRY_ID = /^[a-f0-9]{32}$/;

// eslint-disable-next-line no-control-regex
const CONTROLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g;
const curto = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(CONTROLE, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

/** Valida o corpo do app. O texto mantém as quebras de linha (sem caracteres de controle). */
export const parseRelato = (body: unknown): { ok: true; value: RelatoEnviado } | { ok: false; error: string } => {
  if (typeof body !== "object" || body === null) return { ok: false, error: "Corpo inválido." };
  const b = body as Record<string, unknown>;
  if (!(CATEGORIAS as readonly unknown[]).includes(b.categoria)) return { ok: false, error: "Escolha o tipo do relato." };
  const texto = typeof b.texto === "string" ? b.texto.replace(CONTROLE, " ").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim() : "";
  if (texto.length < TEXTO_MIN) return { ok: false, error: `Conte um pouco mais (pelo menos ${TEXTO_MIN} caracteres).` };
  if (texto.length > TEXTO_MAX) return { ok: false, error: `O texto pode ter até ${TEXTO_MAX} caracteres.` };
  const erro = typeof b.erro === "object" && b.erro !== null ? (b.erro as Record<string, unknown>) : null;
  const onde = typeof erro?.onde === "string" && ONDE_ERRO.test(erro.onde) ? erro.onde : "";
  const sentryId = typeof erro?.sentryId === "string" && SENTRY_ID.test(erro.sentryId) ? erro.sentryId : "";
  return {
    ok: true,
    value: {
      categoria: b.categoria as Categoria, texto, sistema: curto(b.sistema, 30), modelo: curto(b.modelo, 60),
      ...(onde ? { erroOnde: onde } : {}),
      ...(sentryId ? { erroSentryId: sentryId } : {}),
    },
  };
};

export async function handleRelato(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  const user = await requireUser(req, res, "relato");
  if (!user) return;
  if (!(await verificarAppCheck(req, res, "relato"))) return;
  const acao = typeof (req.body as { acao?: unknown } | null)?.acao === "string" ? String((req.body as { acao: string }).acao) : "";
  if (acao) return handleConversa(req, res, user.uid, acao);
  const parsed = parseRelato(req.body);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  if (!(await dentroDoLimite(user.uid, "relato", RELATOS_POR_DIA, 86_400))) {
    return res.status(429).json({ error: "Você já enviou vários relatos hoje. Tente de novo amanhã ou escreva para o suporte." });
  }
  try {
    const v = versaoDoPedido(req);
    const db = getFirestore(getFirebaseApp());
    const ref = await db.collection(RELATOS).add({
      uid: user.uid,
      ...parsed.value,
      versao: v?.versao ?? "",
      plataforma: v?.plataforma ?? "",
      status: "aberto",
      nota: "",
      criadoEm: FieldValue.serverTimestamp(),
      atualizadoEm: FieldValue.serverTimestamp(),
    });
    console.log(JSON.stringify({ evt: "relato_recebido", categoria: parsed.value.categoria }));
    // Push para os administradores que ligaram o aviso (melhor esforço: o relato já está salvo).
    await avisarRelatoNovo(db, getAuth(getFirebaseApp()), ref.id, parsed.value.categoria);
    return res.status(200).json({ ok: true, id: ref.id });
  } catch (erro) {
    console.error(JSON.stringify({ evt: "relato_falhou", message: (erro as Error)?.message ?? String(erro) }));
    return res.status(503).json({ error: "Não foi possível enviar agora. Tente novamente." });
  }
}

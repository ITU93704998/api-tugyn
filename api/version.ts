import { lerRegioesTimes } from "./_lib/regioesTimes";
import { handleCampeonatosTimes } from "./_lib/campeonatosTimesApi";
import { handleWebhookLoja } from "./_lib/campeonatosTimesPremium";
import { handlePerfilSync } from "./_lib/perfilSyncApi";
import { handleDepartamentoMedico } from "./_lib/departamentoMedico";
import { handleLiveActivities } from "./_lib/liveActivities";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleAdminUsuarios } from "./_lib/adminUsuarios";
import { handleAppLinks } from "./_lib/appLinks";
import { handleContacts } from "./_lib/contatos";
import { handleModeracao } from "./_lib/moderacao";
import { handleNotificacoes } from "./_lib/notificacoesGerais";
import { handleRevisao } from "./_lib/revisao";
import { getFirestore } from "firebase-admin/firestore";
import { handleAdminSistema } from "./_lib/adminSistema";
import { handleAdminSuporte } from "./_lib/adminSuporte";
import { handleAdminCustos } from "./_lib/custos";
import { handleRelato } from "./_lib/relatos";
import { handleTransferenciaPartida } from "./_lib/transferenciaPartida";
import { getFirebaseApp } from "./_lib/auth";
import { CONFIG_PADRAO, aplicarConfigRemota, lerConfig } from "./_lib/sistema";
import { compareVersions, isValidVersion, parsePlatform, resolvePolicy } from "./_lib/version";

/**
 * GET /api/version?platform=ios|android&version=1.4.0
 *
 * Público (o app precisa dela ANTES do login) e estático: não toca no Firestore. Devolve a versão
 * mínima (bloqueia) e a mais recente (só avisa), o aviso do topo do app e as funções ligadas. Base nas variáveis da Vercel:
 *   APP_MIN_VERSION[_IOS|_ANDROID]    APP_LATEST_VERSION[_IOS|_ANDROID]
 *   APP_STORE_URL[_IOS|_ANDROID]      APP_UPDATE_MESSAGE (opcional)
 * e, por cima, o que estiver preenchido no painel (Saúde do sistema → `sistema/config`, lido com cache de 30 s). Se o
 * Firestore falhar, valem só as variáveis (nunca bloqueia por erro de leitura).
 */
// As notificações gerais (resource=notificacoes) trabalham até ~20 s por chamada; o resto desta rota responde na hora.
export const config = { maxDuration: 60 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.query?.resource === "campeonatos-times") return handleCampeonatosTimes(req, res);
  // Aviso do RevenueCat (compra e reembolso do Campeonato premium). Sem login: autenticado pelo cabeçalho combinado.
  if (req.query?.resource === "loja-webhook") return handleWebhookLoja(req, res);
  if (req.query?.resource === "perfil-sync") return handlePerfilSync(req, res);
  // Departamento médico de uma turma/time (só membros; confere membro e DM vigentes a cada consulta).
  if (req.query?.resource === "departamento-medico") return handleDepartamentoMedico(req, res);
  if (req.query?.resource === "live-activity") return handleLiveActivities(req, res);
  if (req.query?.resource === "contatos") return handleContacts(req, res);
  // Moderação do painel (Segurança › Denúncias): só administradores. Fica aqui para não criar outra função na Vercel.
  if (req.query?.resource === "moderacao") return handleModeracao(req, res);
  // Notificações do painel para os usuários (Tugyn APP › Notificações): só administradores.
  if (req.query?.resource === "notificacoes") return handleNotificacoes(req, res);
  // Usuários e estatísticas do painel (Tugyn APP › Plataforma): só administradores.
  if (req.query?.resource === "usuarios") return handleAdminUsuarios(req, res);
  // Saúde do sistema e configuração remota do app (Tugyn APP › Plataforma): só administradores.
  if (req.query?.resource === "sistema") return handleAdminSistema(req, res);
  // Ferramentas de suporte (turmas, sessões, exclusões, caixa de relatos) e custos/cotas: só administradores.
  if (req.query?.resource === "suporte") return handleAdminSuporte(req, res);
  if (req.query?.resource === "custos") return handleAdminCustos(req, res);
  // Passar partida offline para outro celular por QR code (sem login; dados já criptografados no aparelho).
  if (req.query?.resource === "transferir-partida") return handleTransferenciaPartida(req, res);
  // Relato de problema enviado pelo app (com login).
  if (req.query?.resource === "relato") return handleRelato(req, res);
  // Pedido de revisão de conta suspensa (app e site, SEM login: a conta suspensa não entra).
  if (req.query?.resource === "revisao") return handleRevisao(req, res);
  // Arquivos que autorizam os links a abrir o app (/.well-known/..., por rewrite no vercel.json; ver _lib/appLinks.ts).
  if (req.query?.resource === "apple-app-site-association" || req.query?.resource === "assetlinks") return handleAppLinks(req, res);
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Método não permitido." });
  }

  const query = req.query ?? {};
  const platform = parsePlatform(query.platform);

  const { policy: base, warnings } = resolvePolicy(process.env, platform);
  for (const warning of warnings) console.error(`[version] configuração: ${warning}`);
  let config = CONFIG_PADRAO;
  try {
    config = await lerConfig(getFirestore(getFirebaseApp()));
  } catch {
    // Firebase Admin indisponível: segue só com as variáveis.
  }
  const policy = aplicarConfigRemota(base, config, platform);
  try { const r = await lerRegioesTimes(getFirestore(getFirebaseApp())); if (r.existe) Object.assign(policy, { regioesTimes: r.config }); } catch { Object.assign(policy, { regioesTimesIndisponiveis: true }); }

  // Registro (sem dados pessoais) de quantas instalações estão sendo bloqueadas.
  const rawVersion = Array.isArray(query.version) ? query.version[0] : query.version;
  if (policy.minVersion && isValidVersion(rawVersion) && compareVersions(rawVersion, policy.minVersion) < 0) {
    console.log(JSON.stringify({ evt: "version_blocked", platform, version: rawVersion, min: policy.minVersion }));
  }

  // A CDN da Vercel guarda por 1 min: trocar a versão mínima faz efeito em até ~1 min.
  res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
  return res.status(200).json(policy);
}

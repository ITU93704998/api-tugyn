import { createHash } from "node:crypto";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { verificarAppCheck } from "./appCheck";
import { dentroDoLimite } from "./rateLimit";

/**
 * Passar uma partida offline para outro celular por QR code: `POST /api/version?resource=transferir-partida`.
 *
 * O app gera um código aleatório (o que vai no QR) e deriva DELE, no aparelho, o identificador e a chave AES-GCM. Aqui
 * chegam só o identificador (hash) e a partida já CRIPTOGRAFADA: o servidor não tem a chave e não consegue ler nada.
 *
 *   { acao: "enviar",  id, dados } → guarda por 15 min (sem sobrescrever um envio com o mesmo id)
 *   { acao: "receber", id }        → devolve e APAGA na hora (uso único)
 *
 * Sem login (partidas offline funcionam sem conta), com App Check e limite por IP. Fica no Upstash Redis (com prazo
 * de validade); sem o Redis, a função responde 503 e o app oferece o arquivo.
 */

export const VALIDADE_SEGUNDOS = 15 * 60;
/** Partida criptografada em base64. Uma partida grande fica bem abaixo (o Upstash aceita até 1 MB por pedido). */
export const MAX_DADOS = 700_000;
const UPSTASH_TIMEOUT_MS = 6000;
const ID_VALIDO = /^[0-9a-f]{64}$/;
const BASE64_VALIDO = /^[A-Za-z0-9+/]+={0,2}$/;

const hash = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 32);

const ipDe = (req: VercelRequest): string => {
  const bruto = req.headers["x-forwarded-for"] ?? req.headers["x-real-ip"];
  const valor = Array.isArray(bruto) ? bruto[0] : bruto;
  return (typeof valor === "string" ? valor.split(",")[0].trim() : "") || "sem-ip";
};

export const parseId = (v: unknown): string | null => (typeof v === "string" && ID_VALIDO.test(v) ? v : null);

export const parseDados = (v: unknown): string | null =>
  typeof v === "string" && v.length >= 24 && v.length <= MAX_DADOS && v.length % 4 === 0 && BASE64_VALIDO.test(v) ? v : null;

const chave = (id: string) => "tp:" + id;

/** Um comando no Upstash. Lança erro se ele não estiver configurado ou falhar. */
async function upstash(comando: string[]): Promise<unknown> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("upstash_ausente");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTASH_TIMEOUT_MS);
  try {
    const resposta = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(comando),
      signal: controller.signal,
    });
    if (!resposta.ok) throw new Error("upstash_" + resposta.status);
    const corpo = (await resposta.json()) as { result?: unknown; error?: unknown };
    if (corpo.error) throw new Error("upstash_erro");
    return corpo.result ?? null;
  } finally {
    clearTimeout(timer);
  }
}

const INDISPONIVEL = { error: "A transferência por QR code não está disponível agora. Use “Arquivo”." };

export async function handleTransferenciaPartida(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  if (!(await verificarAppCheck(req, res, "transferir-partida", true))) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const id = parseId(body.id);
  if (!id) return res.status(400).json({ error: "Código inválido." });
  const ip = hash(ipDe(req));

  if (body.acao === "enviar") {
    const dados = parseDados(body.dados);
    if (!dados) return res.status(413).json({ error: "A partida é grande demais para o QR code. Use “Arquivo”." });
    if (!(await dentroDoLimite(ip, "transferir-partida-enviar", 20, 3600))) {
      return res.status(429).json({ error: "Muitos envios seguidos. Tente de novo mais tarde." });
    }
    try {
      const gravou = await upstash(["SET", chave(id), dados, "EX", String(VALIDADE_SEGUNDOS), "NX"]);
      if (gravou !== "OK") return res.status(409).json({ error: "Gere um novo QR code e tente de novo." });
      console.log(JSON.stringify({ evt: "transferir_partida_enviada", tamanho: dados.length }));
      return res.status(200).json({ ok: true, expiraEm: Date.now() + VALIDADE_SEGUNDOS * 1000 });
    } catch (erro) {
      console.error(JSON.stringify({ evt: "transferir_partida_falhou", acao: "enviar", message: (erro as Error)?.message ?? String(erro) }));
      return res.status(503).json(INDISPONIVEL);
    }
  }

  if (body.acao === "receber") {
    // Limite mais apertado por IP: cada tentativa errada é um palpite de código.
    if (!(await dentroDoLimite(ip, "transferir-partida-receber", 30, 3600))) {
      return res.status(429).json({ error: "Muitas tentativas seguidas. Tente de novo mais tarde." });
    }
    try {
      const dados = await upstash(["GETDEL", chave(id)]);
      if (typeof dados !== "string" || !dados) {
        return res.status(404).json({ error: "Código não encontrado. Ele vale por 15 minutos e só pode ser usado uma vez: gere outro no celular de origem." });
      }
      console.log(JSON.stringify({ evt: "transferir_partida_recebida", tamanho: dados.length }));
      return res.status(200).json({ dados });
    } catch (erro) {
      console.error(JSON.stringify({ evt: "transferir_partida_falhou", acao: "receber", message: (erro as Error)?.message ?? String(erro) }));
      return res.status(503).json(INDISPONIVEL);
    }
  }

  return res.status(400).json({ error: "Ação inválida." });
}

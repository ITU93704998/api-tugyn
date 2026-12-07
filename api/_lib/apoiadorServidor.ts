/**
 * Conferência do Tugyn Apoiador NO SERVIDOR, direto no RevenueCat (direito "apoiador", o mesmo do app). O app confere a
 * assinatura só para as telas; o que roda no servidor por conta da assinatura (ex.: lembretes de cobrança do financeiro)
 * confere aqui, para não depender de um campo que o próprio usuário pode gravar.
 *
 * Variáveis: REVENUECAT_SECRET_KEY (a mesma da conferência do Campeonato premium) e, só para testes com compras de teste,
 * REVENUECAT_PERMITIR_SANDBOX=sim.
 */
export const DIREITO_APOIADOR = "apoiador";

type Buscar = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
type Dados = Record<string, unknown>;
const objeto = (v: unknown): Dados | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Dados) : null);

/**
 * true = assina agora; false = não assina (sem o direito, vencido, ou compra de teste sem permissão);
 * null = não deu para saber (sem chave, erro de rede ou resposta inesperada). Quem chama trata null como "não libera".
 */
export async function assinaApoiador(uid: string, buscar: Buscar = fetch as unknown as Buscar, agora = Date.now()): Promise<boolean | null> {
  const chave = process.env.REVENUECAT_SECRET_KEY;
  if (!chave) return null;
  let corpo: unknown;
  try {
    const r = await buscar(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(uid)}`, {
      headers: { Authorization: `Bearer ${chave}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    corpo = await r.json();
  } catch {
    return null;
  }
  const assinante = objeto(objeto(corpo)?.subscriber);
  if (!assinante) return null;
  const direito = objeto(objeto(assinante.entitlements)?.[DIREITO_APOIADOR]);
  if (!direito) return false;
  const produto = typeof direito.product_identifier === "string" ? direito.product_identifier : "";
  const sandbox = objeto(objeto(assinante.subscriptions)?.[produto])?.is_sandbox === true;
  if (sandbox && process.env.REVENUECAT_PERMITIR_SANDBOX !== "sim") return false;
  if (direito.expires_date === null) return true;
  const expira = typeof direito.expires_date === "string" ? Date.parse(direito.expires_date) : NaN;
  return Number.isFinite(expira) && expira > agora;
}

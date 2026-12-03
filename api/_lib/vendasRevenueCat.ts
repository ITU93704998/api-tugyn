/**
 * Painel › Visão geral › Vendas: números somados do RevenueCat (API v2, só leitura). Nada de usuário individual sai daqui.
 *
 * Variáveis da Vercel: REVENUECAT_V2_KEY (chave secreta v2 com leitura de métricas e gráficos) e REVENUECAT_PROJECT_ID.
 * Sem elas, a tela mostra como configurar. A resposta fica 10 min em memória (a API de gráficos do RevenueCat tem limite
 * baixo de consultas); "Atualizar" no painel ignora o cache, mas a rota de admin já limita a 60 chamadas por minuto.
 * Nunca registra a chave nem os valores em log.
 */

const BASE = "https://api.revenuecat.com/v2";
const CACHE_MS = 10 * 60_000;
export const MOEDA = "BRL";

export type MetricaId = "revenue" | "mrr" | "active_subscriptions" | "active_trials" | "new_customers" | "active_users";
const METRICAS: MetricaId[] = ["revenue", "mrr", "active_subscriptions", "active_trials", "new_customers", "active_users"];

export interface Vendas {
  configurado: boolean;
  geradoEm: number;
  moeda: string;
  metricas: Partial<Record<MetricaId, number>>;
  /** Faturamento por mês (início do mês em ms, valor). O último é o mês atual, ainda incompleto. */
  meses: Array<{ mes: number; valor: number; incompleto: boolean }>;
  /** O gráfico falhou mas as métricas vieram (ou o contrário): a tela avisa em vez de mostrar zero. */
  parcial: boolean;
}

type Buscar = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const numero = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** `{ metrics: [{ id, value }] }` → { revenue: 1284.5, ... }. Ids desconhecidos e valores inválidos são ignorados. */
export const lerMetricas = (raw: unknown): Partial<Record<MetricaId, number>> => {
  const out: Partial<Record<MetricaId, number>> = {};
  if (!isRecord(raw) || !Array.isArray(raw.metrics)) return out;
  for (const m of raw.metrics) {
    if (!isRecord(m) || typeof m.id !== "string" || !(METRICAS as string[]).includes(m.id)) continue;
    const v = numero(m.value);
    if (v !== null && v >= 0) out[m.id as MetricaId] = v;
  }
  return out;
};

/** Data do ponto do gráfico: segundos ou milissegundos desde 1970, ou texto ISO ("2026-11-01"). */
const instante = (v: unknown): number | null => {
  const n = numero(v);
  if (n !== null) return n < 1e11 ? n * 1000 : n;
  if (typeof v === "string") { const t = Date.parse(v); return Number.isFinite(t) ? t : null; }
  return null;
};

/**
 * Gráfico de faturamento por mês. Aceita os dois formatos que a API usa: lista de objetos
 * (`{ cohort | date, value, measure?, incomplete? }`, só a primeira medida) ou lista de pares `[data, valor]`.
 */
export const lerMeses = (raw: unknown, maximo = 12): Vendas["meses"] => {
  if (!isRecord(raw) || !Array.isArray(raw.values)) return [];
  const porMes = new Map<number, { valor: number; incompleto: boolean }>();
  for (const p of raw.values) {
    let quando: number | null = null; let valor: number | null = null; let incompleto = false;
    if (Array.isArray(p)) { quando = instante(p[0]); valor = numero(p[1]); }
    else if (isRecord(p)) {
      if (p.measure !== undefined && Number(p.measure) !== 0) continue;
      quando = instante(p.cohort ?? p.date ?? p.timestamp); valor = numero(p.value); incompleto = p.incomplete === true;
    }
    if (quando === null || valor === null || valor < 0) continue;
    const d = new Date(quando);
    const mes = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const atual = porMes.get(mes);
    porMes.set(mes, { valor: (atual?.valor ?? 0) + valor, incompleto: (atual?.incompleto ?? false) || incompleto });
  }
  return [...porMes.entries()].sort((a, b) => a[0] - b[0]).slice(-maximo).map(([mes, v]) => ({ mes, valor: Math.round(v.valor * 100) / 100, incompleto: v.incompleto }));
};

const dia = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** O endereço do painel do RevenueCat mostra só o código ("4e6e6277"); a API v2 usa "proj4e6e6277". Aceita os dois. */
export const idDoProjeto = (valor: string): string => {
  const v = valor.trim();
  return /^[a-f0-9]{8}$/i.test(v) ? `proj${v}` : v;
};

let cache: { valor: Vendas; em: number } | null = null;
export const limparCacheVendas = () => { cache = null; };

export async function carregarVendas(opts: { atualizar?: boolean; agora?: number; buscar?: Buscar; chave?: string; projeto?: string } = {}): Promise<Vendas> {
  const agora = opts.agora ?? Date.now();
  const chave = opts.chave ?? process.env.REVENUECAT_V2_KEY ?? "";
  const projeto = idDoProjeto(opts.projeto ?? process.env.REVENUECAT_PROJECT_ID ?? "");
  if (!chave || !/^[A-Za-z0-9_-]{1,64}$/.test(projeto)) return { configurado: false, geradoEm: agora, moeda: MOEDA, metricas: {}, meses: [], parcial: false };
  if (cache && !opts.atualizar && agora - cache.em < CACHE_MS) return cache.valor;

  const buscar: Buscar = opts.buscar ?? ((url, init) => fetch(url, init));
  const headers = { Authorization: `Bearer ${chave}`, Accept: "application/json" };
  const pedir = async (caminho: string): Promise<unknown | null> => {
    try {
      const r = await buscar(`${BASE}/projects/${encodeURIComponent(projeto)}${caminho}`, { headers, signal: AbortSignal.timeout(8000) });
      if (!r.ok) { console.warn(JSON.stringify({ evt: "vendas_revenuecat_falhou", status: r.status, rota: caminho.split("?")[0] })); return null; }
      return await r.json();
    } catch {
      console.warn(JSON.stringify({ evt: "vendas_revenuecat_falhou", status: 0, rota: caminho.split("?")[0] }));
      return null;
    }
  };

  const inicio = new Date(agora); inicio.setUTCDate(1); inicio.setUTCMonth(inicio.getUTCMonth() - 11);
  const [visao, grafico] = await Promise.all([
    pedir(`/metrics/overview?currency=${MOEDA}`),
    pedir(`/charts/revenue?resolution=month&currency=${MOEDA}&start_date=${dia(inicio.getTime())}&end_date=${dia(agora)}`),
  ]);
  if (visao === null && grafico === null) throw new Error("RevenueCat indisponível");
  const valor: Vendas = {
    configurado: true, geradoEm: agora, moeda: MOEDA,
    metricas: lerMetricas(visao), meses: lerMeses(grafico), parcial: visao === null || grafico === null,
  };
  cache = { valor, em: agora };
  return valor;
}

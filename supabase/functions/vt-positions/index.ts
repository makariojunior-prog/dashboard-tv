// Proxy do rastreamento Velotrack para o painel da Cantina TV.
//
// Por quê: este repositório é PÚBLICO no GitHub e o HTML tinha o usuário e a senha do
// Velotrack fixos no código, visíveis para qualquer pessoa (a senha já foi trocada).
// Esta função faz o login e a consulta no servidor; o navegador da TV só chama esta
// função, nunca vê a senha.
//
// Segredos (Deno.env), configurados no dashboard do Supabase (Edge Functions → Secrets),
// nunca no código: VT_USER, VT_PASS
//
// Deploy (projeto compartilhado taicaxtjtikdajmhtsxc):
//   npx supabase functions deploy vt-positions --project-ref taicaxtjtikdajmhtsxc --use-api
// (--use-api empacota sem precisar do Docker)

import md5 from "npm:blueimp-md5@2.19.0";

const VT_BASE = "https://track.velotrack.com.br/api/index.php";
const VT_USER = Deno.env.get("VT_USER");
const VT_PASS = Deno.env.get("VT_PASS");

const ALLOWED_ORIGINS = new Set([
  "https://tv.cantinaemcasa.com",
  "http://localhost:5599",
  "http://localhost:3000",
]);

type VtSession = { uid: string; browser: string; idcustomer: string };
let sess: VtSession | null = null;

// Cache curto: a TV consulta a cada 30s; várias TVs/abas não precisam gerar
// uma chamada nova ao Velotrack cada uma.
let cache: { vehicles: unknown; at: number } | null = null;
const CACHE_MS = 15_000;

async function vtLogin(): Promise<VtSession> {
  if (!VT_USER || !VT_PASS) {
    throw new Error("VT_USER/VT_PASS não configurados nos secrets da função.");
  }
  const ts = Date.now();
  const passHash = md5(VT_PASS);
  const uidHash = md5(`${VT_USER}:${passHash}:${ts}`);
  const ua = "cantina-tv-proxy/1.0";
  const res = await fetch(`${VT_BASE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ desc_uid: uidHash, desc_useragent: ua, desc_data: ts }),
  });
  if (!res.ok) throw new Error(`VT login HTTP ${res.status}`);
  const d = await res.json();
  sess = { uid: d.desc_uid_retorno, browser: ua, idcustomer: d.idcustomer };
  return sess;
}

async function fetchPositions(): Promise<unknown> {
  if (!sess) await vtLogin();
  const res = await fetch(`${VT_BASE}/mobile/${sess!.idcustomer}/positionv2`, {
    headers: { uid: sess!.uid, browser: sess!.browser },
  });
  if (res.status === 401) {
    sess = null;
    await vtLogin();
    return fetchPositions();
  }
  if (!res.ok) throw new Error(`VT positions HTTP ${res.status}`);
  return somenteCampos(await res.json());
}

// Só o que o mapa da TV usa. A Velotrack manda junto dados do aparelho (inclusive a
// senha do Bluetooth do rastreador), que nunca podem sair daqui.
const CAMPOS = ["latitude", "longitude", "connected", "speed", "vehicle_code", "description", "driver", "address"];

function somenteCampos(positions: unknown) {
  if (!Array.isArray(positions)) throw new Error("Resposta inesperada da Velotrack");
  return positions.map((p: Record<string, unknown>) => Object.fromEntries(CAMPOS.map((c) => [c, p[c]])));
}

function corsHeaders(origin: string | null) {
  return {
    "Access-Control-Allow-Origin": origin && ALLOWED_ORIGINS.has(origin) ? origin : "https://tv.cantinaemcasa.com",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-tv-token",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  };
}

// Chave que a TV recebe ao acertar o PIN (RPC tv_login). Enquanto for false, quem não manda
// chave ainda passa (TV antiga); chave errada é sempre recusada. Vira true quando a TV nova estiver no ar.
const EXIGIR_CHAVE = false;

async function chaveAceita(req: Request): Promise<boolean> {
  const token = req.headers.get("x-tv-token");
  if (!token) return !EXIGIR_CHAVE;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/tv_sessao_valida`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_token: token }),
  });
  if (!res.ok) throw new Error(`tv_sessao_valida HTTP ${res.status}`);
  return (await res.json()) === true;
}

Deno.serve(async (req) => {
  const cors = corsHeaders(req.headers.get("origin"));

  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "GET") {
    return new Response(JSON.stringify({ error: "method not allowed" }), {
      status: 405,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  try {
    if (!(await chaveAceita(req))) {
      return new Response(JSON.stringify({ error: "Chave da TV inválida: digite o PIN de novo." }), {
        status: 401,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    if (cache && Date.now() - cache.at < CACHE_MS) {
      return new Response(JSON.stringify(cache.vehicles), {
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }
    const vehicles = await fetchPositions();
    cache = { vehicles, at: Date.now() };
    return new Response(JSON.stringify(vehicles), {
      headers: { ...cors, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("[vt-positions]", e);
    return new Response(JSON.stringify({ error: "Falha ao consultar o rastreamento." }), {
      status: 502,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }
});

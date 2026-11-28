// Darresni AI backend: checks the student is signed in, counts their daily AI uses,
// then asks the AI model through OpenRouter. The OpenRouter key stays on the server
// (an Edge Function secret if set, otherwise the encrypted Supabase vault).
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
// Main text model, then a faster backup used when the main one is busy.
const MODEL = Deno.env.get("AI_MODEL") ?? "nvidia/nemotron-3-ultra-550b-a55b:free";
const BACKUP_MODEL = Deno.env.get("AI_BACKUP_MODEL") ?? "nvidia/nemotron-3.5-lightning:free";
// Photo model (reads handwriting, diagrams and worksheets), then a backup.
const VISION_MODEL = Deno.env.get("AI_VISION_MODEL") ?? "nvidia/nemotron-3.5-super-vl:free";
const VISION_BACKUP = Deno.env.get("AI_VISION_BACKUP") ?? "google/gemma-4-31b-it:free";

function secretKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    if (keys.default) return keys.default;
  } catch (_) { /* fall back */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}
const admin = createClient(Deno.env.get("SUPABASE_URL")!, secretKey(), { auth: { persistSession: false } });

let cachedKey = "";
let cachedAt = 0;
async function openRouterKey(): Promise<string> {
  const env = Deno.env.get("OPENROUTER_API_KEY");
  if (env) return env;
  if (cachedKey && Date.now() - cachedAt < 5 * 60_000) return cachedKey;
  const { data, error } = await admin.rpc("get_openrouter_key");
  if (error) { console.error("vault", error); return ""; }
  cachedKey = data ?? "";
  cachedAt = Date.now();
  return cachedKey;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SYSTEM = "You are Darresni, a study assistant for school students in Lebanon (Brevet and Bac, taught in English, French and Arabic). Be accurate, clear, kind and encouraging. Only help with learning. If you are not sure of a fact, say so. If a photo is unclear or you cannot read part of it, say which part.";

async function ask(key: string, model: string, messages: unknown[], wantJson: boolean, think: boolean) {
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://d0v4z.github.io/darresni/",
      "X-Title": "Darresni AI",
    },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: wantJson || think ? 8000 : 2500,
      temperature: wantJson ? 0.3 : 0.6,
      reasoning: think ? { enabled: true, exclude: true } : { enabled: false },
    }),
  });
  const d = await r.json().catch(() => ({}));
  const text: string = r.ok ? (d?.choices?.[0]?.message?.content ?? "") : "";
  if (!r.ok || !text.trim()) console.error("openrouter", model, r.status, JSON.stringify(d).slice(0, 500));
  return { ok: r.ok && !!text.trim(), status: r.status, text };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "not_signed_in" }, 401);
    const { data: { user }, error: authErr } = await admin.auth.getUser(token);
    if (authErr || !user) return json({ error: "not_signed_in" }, 401);

    const body = await req.json().catch(() => null);
    if (!body) return json({ error: "bad_request" }, 400);
    let messages: { role: string; content: unknown }[] =
      typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.messages;
    if (!Array.isArray(messages) || !messages.length) return json({ error: "bad_request" }, 400);
    messages = messages
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-20)
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, 40000) }));
    if (!messages.length || messages[messages.length - 1].role !== "user") return json({ error: "bad_request" }, 400);

    const images: string[] = Array.isArray(body.images)
      ? body.images.filter((u: unknown) => typeof u === "string" && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(u) && u.length < 7_000_000).slice(0, 3)
      : [];
    const models = images.length ? [VISION_MODEL, VISION_BACKUP] : [MODEL, BACKUP_MODEL];
    if (images.length) {
      if (!VISION_MODEL) return json({ error: "no_vision" }, 400);
      const last = messages[messages.length - 1];
      last.content = [{ type: "text", text: String(last.content) }, ...images.map((url) => ({ type: "image_url", image_url: { url } }))];
    }

    const key = await openRouterKey();
    if (!key) return json({ error: "server" }, 500);

    const { data: use, error: useErr } = await admin.rpc("consume_ai", { p_user: user.id });
    if (useErr) { console.error("consume_ai", useErr); return json({ error: "server" }, 500); }
    if (!use.ok) {
      if (use.reason === "off") return json({ error: "ai_off" }, 503);
      if (use.reason === "disabled") return json({ error: "disabled" }, 403);
      return json({ error: "limit", limit: use.limit, plan: use.plan }, 429);
    }

    const wantJson = !!body.json;
    const think = body.tier === "complex";
    const full = [{ role: "system", content: SYSTEM + (wantJson ? " Reply with valid JSON only: no markdown fences, no text before or after." : " Reply in plain text without markdown.") }, ...messages];

    let res = await ask(key, models[0], full, wantJson, think);
    if (!res.ok && models[1] && models[1] !== models[0] && (res.status === 429 || res.status >= 500 || res.status === 404 || res.status === 200)) {
      res = await ask(key, models[1], full, wantJson, think);
    }
    if (!res.ok) return json({ error: res.status === 429 ? "busy" : "ai_failed" }, 502);
    return json({ text: res.text, used: use.used, limit: use.limit, plan: use.plan });
  } catch (e) {
    console.error("server", e);
    return json({ error: "server" }, 500);
  }
});

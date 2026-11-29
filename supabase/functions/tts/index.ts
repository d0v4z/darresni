// Darresni podcast voices: turns one podcast line into speech.
// Podcast voices are a Pro feature (the 7-day trial counts). Checks the student is signed in,
// counts the characters they use per day,
// then asks a free text-to-speech model through OpenRouter. The key stays on the server.
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "x-tts-used, x-tts-limit",
};
const MODEL = Deno.env.get("TTS_MODEL") ?? "fish-audio/s2.1-pro-free:free";
const BACKUP = Deno.env.get("TTS_BACKUP_MODEL") ?? "heygen/heygen-voice-1-turbo:free";

// Fish Audio voice ids: host (Aria / Claire in French) and guest (Ethan).
const FISH: Record<string, Record<string, string>> = {
  en: { host: "933563129e564b19a115bedd57b7406a", guest: "536d3a5e000945adb7038665781a4aca" },
  fr: { host: "5567200c7d8341738f0892bbacd3be3c", guest: "536d3a5e000945adb7038665781a4aca" },
  ar: { host: "933563129e564b19a115bedd57b7406a", guest: "536d3a5e000945adb7038665781a4aca" },
};
const HEYGEN: Record<string, string> = { host: "nadine", guest: "bram" };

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

// Wrap raw 16-bit mono PCM in a WAV header so browsers can play it.
function wav(pcm: Uint8Array, rate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  const v = new DataView(out.buffer);
  const s = (o: number, t: string) => { for (let i = 0; i < t.length; i++) out[o + i] = t.charCodeAt(i); };
  s(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); s(8, "WAVE"); s(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, "data"); v.setUint32(40, pcm.length, true); out.set(pcm, 44);
  return out;
}

async function speak(key: string, body: Record<string, unknown>) {
  return await fetch("https://openrouter.ai/api/v1/audio/speech", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://d0v4z.github.io/darresni/",
      "X-Title": "Darresni AI",
    },
    body: JSON.stringify(body),
  });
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
    const text = typeof body?.text === "string" ? body.text.replace(/\s+/g, " ").trim().slice(0, 700) : "";
    if (!text) return json({ error: "bad_request" }, 400);
    const role = body.voice === "guest" ? "guest" : "host";
    const lang = ["en", "fr", "ar"].includes(body.lang) ? body.lang : "en";
    const mood = typeof body.mood === "string" && /^[a-z ]{2,20}$/.test(body.mood) ? `[${body.mood}] ` : "";

    const key = await openRouterKey();
    if (!key) return json({ error: "server" }, 500);

    const { data: use, error: useErr } = await admin.rpc("consume_tts", { p_user: user.id, p_chars: text.length });
    if (useErr) { console.error("consume_tts", useErr); return json({ error: "server" }, 500); }
    if (!use.ok) {
      if (use.reason === "off") return json({ error: "ai_off" }, 503);
      if (use.reason === "feature_off") return json({ error: "feature_off" }, 403);
      if (use.reason === "disabled") return json({ error: "disabled" }, 403);
      if (use.reason === "pro_only") return json({ error: "pro_only" }, 403);
      return json({ error: "voice_limit", limit: use.limit }, 429);
    }
    const extra = { "x-tts-used": String(use.used), "x-tts-limit": String(use.limit) };

    let r = await speak(key, { model: MODEL, input: mood + text, voice: FISH[lang][role], response_format: "mp3" });
    if (r.ok) {
      return new Response(r.body, { headers: { ...CORS, ...extra, "Content-Type": r.headers.get("content-type") ?? "audio/mpeg", "Cache-Control": "no-store" } });
    }
    console.error("tts main", r.status, (await r.text()).slice(0, 400));

    // Backup voice (English-style voices, PCM only).
    r = await speak(key, { model: BACKUP, input: text, voice: HEYGEN[role], response_format: "pcm" });
    if (r.ok) {
      const pcm = new Uint8Array(await r.arrayBuffer());
      return new Response(wav(pcm, 44100), { headers: { ...CORS, ...extra, "Content-Type": "audio/wav", "Cache-Control": "no-store" } });
    }
    console.error("tts backup", r.status, (await r.text()).slice(0, 400));
    return json({ error: r.status === 429 ? "busy" : "tts_failed" }, 502);
  } catch (e) {
    console.error("server", e);
    return json({ error: "server" }, 500);
  }
});

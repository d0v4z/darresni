// Darresni admin backend. Every request must carry the admin password, which is
// checked against a bcrypt hash in the database vault. Too many wrong tries locks the IP out.
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function secretKey(): string {
  try { const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}"); if (k.default) return k.default; } catch (_) { /* */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}
const db = createClient(Deno.env.get("SUPABASE_URL")!, secretKey(), { auth: { persistSession: false } });
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const UUID = /^[0-9a-f-]{36}$/i;
const clamp = (v: unknown, lo: number, hi: number, d: number) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };

async function log(action: string, target: string | null, detail: unknown = null) {
  await db.from("admin_log").insert({ action, target, detail });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
    const bucket = "admin:" + ip;
    const since = new Date(Date.now() - 15 * 60_000).toISOString();
    const { count: fails } = await db.from("rate_hits").select("id", { count: "exact", head: true }).eq("bucket", bucket).gte("at", since);
    if ((fails ?? 0) >= 8) return json({ error: "locked" }, 429);

    const body = await req.json().catch(() => null);
    if (!body || typeof body.password !== "string") return json({ error: "bad_request" }, 400);
    const { data: ok } = await db.rpc("admin_check", { p: body.password });
    if (!ok) {
      await db.from("rate_hits").insert({ bucket });
      await new Promise((r) => setTimeout(r, 800));
      return json({ error: "wrong_password" }, 401);
    }

    const a = String(body.action ?? "");
    const id = typeof body.id === "string" && UUID.test(body.id) ? body.id : null;
    const need = () => { if (!id) throw new Error("no user id"); return id; };

    switch (a) {
      case "login": await log("login", null, { ip }); return json({ ok: true });
      case "stats": { const { data, error } = await db.rpc("admin_stats"); if (error) throw error; return json(data); }
      case "users": { const { data, error } = await db.rpc("admin_users"); if (error) throw error; return json(data); }
      case "user": { const { data, error } = await db.rpc("admin_user", { p_user: need() }); if (error) throw error; return json(data); }
      case "set_plan": {
        const plan = body.plan === "pro" ? "pro" : "free";
        const months = Number(body.months) || 0;
        const until = plan === "pro" && months > 0 ? new Date(Date.now() + months * 30.44 * 86400_000).toISOString() : null;
        const { error } = await db.from("profiles").update({ plan, pro_until: until }).eq("id", need());
        if (error) throw error;
        await log(plan === "pro" ? "grant_pro" : "revoke_pro", id, { months: months || (plan === "pro" ? "lifetime" : null) });
        return json({ ok: true });
      }
      case "reset_usage": {
        const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Beirut" }).format(new Date());
        const { error } = await db.from("ai_usage").delete().eq("user_id", need()).eq("day", day);
        if (error) throw error;
        const { error: e2 } = await db.from("tts_usage").delete().eq("user_id", id!).eq("day", day);
        if (e2) throw e2;
        await log("reset_usage", id); return json({ ok: true });
      }
      case "disable": case "enable": {
        const off = a === "disable";
        const { error } = await db.from("profiles").update({ disabled: off }).eq("id", need());
        if (error) throw error;
        const { error: e2 } = await db.auth.admin.updateUserById(id!, { ban_duration: off ? "876000h" : "none" });
        if (e2) throw e2;
        await log(a, id); return json({ ok: true });
      }
      case "set_password": {
        const pw = String(body.newPassword ?? "");
        if (pw.length < 6) return json({ error: "Password must be at least 6 characters." }, 400);
        const { error } = await db.auth.admin.updateUserById(need(), { password: pw });
        if (error) throw error;
        await log("set_password", id); return json({ ok: true });
      }
      case "rename": {
        const name = String(body.name ?? "").slice(0, 80);
        const { error } = await db.from("profiles").update({ name }).eq("id", need());
        if (error) throw error;
        await log("rename", id, { name }); return json({ ok: true });
      }
      case "delete_user": {
        const { error } = await db.auth.admin.deleteUser(need());
        if (error) throw error;
        await log("delete_user", id, { email: body.email ?? null }); return json({ ok: true });
      }
      case "settings": { const { data, error } = await db.from("app_settings").select("data, updated_at").eq("id", 1).single(); if (error) throw error; return json(data); }
      case "save_settings": {
        const s = body.settings ?? {};
        const clean = {
          ai_enabled: !!s.ai_enabled, signups_enabled: !!s.signups_enabled,
          free_limit: clamp(s.free_limit, 0, 1000, 5),
          pro_limit: clamp(s.pro_limit, 0, 5000, 200),
          tts_free_chars: clamp(s.tts_free_chars, 0, 200000, 8000),
          tts_pro_chars: clamp(s.tts_pro_chars, 0, 1000000, 80000),
          announcement: String(s.announcement ?? "").slice(0, 300),
          features: Object.fromEntries(["solve", "grade", "mock", "podcast", "chat", "exams", "translate"].map((k) => [k, s.features?.[k] !== false])),
        };
        const { error } = await db.from("app_settings").update({ data: clean, updated_at: new Date().toISOString() }).eq("id", 1);
        if (error) throw error;
        await log("save_settings", null, clean); return json({ ok: true, data: clean });
      }
      case "reviews": { const { data, error } = await db.from("reviews").select("id, user_id, display_name, grade, rating, body, lang, status, created_at, updated_at").order("updated_at", { ascending: false }).limit(500); if (error) throw error; return json(data); }
      case "review_status": {
        const rid = Number(body.reviewId); const st = String(body.status ?? "");
        if (!Number.isInteger(rid) || !["approved", "hidden", "pending"].includes(st)) return json({ error: "bad_request" }, 400);
        const { error } = await db.from("reviews").update({ status: st }).eq("id", rid);
        if (error) throw error;
        await log("review_" + st, null, { review: rid }); return json({ ok: true });
      }
      case "review_delete": {
        const rid = Number(body.reviewId);
        if (!Number.isInteger(rid)) return json({ error: "bad_request" }, 400);
        const { error } = await db.from("reviews").delete().eq("id", rid);
        if (error) throw error;
        await log("review_delete", null, { review: rid }); return json({ ok: true });
      }
      case "log": { const { data, error } = await db.from("admin_log").select("*").order("at", { ascending: false }).limit(200); if (error) throw error; return json(data); }
      case "change_admin_password": {
        const pw = String(body.newPassword ?? "");
        if (pw.length < 8) return json({ error: "The new admin password needs at least 8 characters." }, 400);
        const { error } = await db.rpc("admin_set_password", { p: pw });
        if (error) throw error;
        await log("change_admin_password", null); return json({ ok: true });
      }
      default: return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    console.error("admin", e);
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});

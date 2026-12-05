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
      case "stats": {
        const { data, error } = await db.rpc("admin_stats"); if (error) throw error;
        const { data: st } = await db.from("ai_status").select("capped_until").eq("id", 1).maybeSingle();
        return json({ ...data, ai_capped_until: st?.capped_until && Date.parse(st.capped_until) > Date.now() ? st.capped_until : null });
      }
      case "ai_uncap": {
        const { error } = await db.from("ai_status").update({ capped_until: null, updated_at: new Date().toISOString() }).eq("id", 1);
        if (error) throw error;
        await log("ai_uncap", null); return json({ ok: true });
      }
      case "users": { const { data, error } = await db.rpc("admin_users"); if (error) throw error; return json(data); }
      case "user": {
        const { data, error } = await db.rpc("admin_user", { p_user: need() }); if (error) throw error;
        const { data: cu } = await db.from("code_uses").select("id, code, status, amount, created_at, paid_at").eq("user_id", id!).order("created_at", { ascending: false }).limit(1).maybeSingle();
        let code = null;
        if (cu) { const { data: pc } = await db.from("promo_codes").select("price, expires_at, active, employee_id").eq("code", cu.code).maybeSingle();
          let emp = null; if (pc?.employee_id) { const { data: e } = await db.from("employees").select("name").eq("id", pc.employee_id).maybeSingle(); emp = e?.name ?? null; }
          code = { ...cu, price: pc?.price ?? null, employee: emp }; }
        const { data: emp } = await db.from("employees").select("id, name").eq("user_id", id!).maybeSingle();
        return json({ ...data, code, employee: emp ?? null });
      }
      case "sales": { const { data, error } = await db.rpc("admin_sales"); if (error) throw error; return json(data); }
      case "sale_add": {
        const uid = need();
        const plan = ["month", "year", "custom"].includes(body.plan) ? body.plan : "month";
        const months = plan === "year" ? 12 : plan === "month" ? 1 : Math.max(0.25, Math.min(120, Number(body.months) || 1));
        const amount = Math.round(Number(body.amount) * 100) / 100;
        if (!Number.isFinite(amount) || amount < 0 || amount >= 100000) return json({ error: "Enter the amount they paid." }, 400);
        const method = ["whish", "cash", "other"].includes(body.method) ? body.method : "whish";
        const now = new Date();
        let code: string | null = null, emp: string | null = null;
        if (body.useCode) {
          const { data: cu } = await db.from("code_uses").select("id, code, status").eq("user_id", uid).eq("status", "applied").order("created_at", { ascending: false }).limit(1).maybeSingle();
          if (!cu) return json({ error: "This student has no unused code." }, 400);
          const { data: pc } = await db.from("promo_codes").select("employee_id").eq("code", cu.code).maybeSingle();
          code = cu.code; emp = pc?.employee_id ?? null;
          const { error: ec } = await db.from("code_uses").update({ status: "paid", amount, paid_at: now.toISOString() }).eq("id", cu.id); if (ec) throw ec;
        }
        const { error: es } = await db.from("sales").insert({ user_id: uid, amount, plan, months, method, code, employee_id: emp, note: String(body.note ?? "").slice(0, 200) || null });
        if (es) throw es;
        const { data: p } = await db.from("profiles").select("plan, pro_until").eq("id", uid).single();
        let until: string | null;
        if (p?.plan === "pro" && !p.pro_until) until = null; // already Pro for life
        else {
          const base = p?.plan === "pro" && p.pro_until && Date.parse(p.pro_until) > now.getTime() ? Date.parse(p.pro_until) : now.getTime();
          until = new Date(base + months * 30.44 * 86400_000).toISOString();
        }
        const { error: e2 } = await db.from("profiles").update({ plan: "pro", pro_until: until }).eq("id", uid); if (e2) throw e2;
        await log("sale_add", uid, { amount, plan, months, method, code }); return json({ ok: true, pro_until: until });
      }
      case "sale_delete": {
        const sid = Number(body.saleId); if (!Number.isInteger(sid)) return json({ error: "bad_request" }, 400);
        const { data: sl } = await db.from("sales").select("*").eq("id", sid).maybeSingle();
        if (!sl) return json({ error: "That sale doesn't exist." }, 400);
        if (sl.code && sl.user_id) await db.from("code_uses").update({ status: "applied", amount: null, paid_at: null }).eq("code", sl.code).eq("user_id", sl.user_id);
        const { error } = await db.from("sales").delete().eq("id", sid); if (error) throw error;
        await log("sale_delete", sl.user_id, { id: sid, amount: sl.amount, plan: sl.plan, code: sl.code }); return json({ ok: true });
      }
      case "team": { const { data, error } = await db.rpc("admin_team"); if (error) throw error; return json(data); }
      case "emp_save": {
        const e = body.employee ?? {};
        const row = { name: String(e.name ?? "").trim().slice(0, 80), kind: ["school", "university", "other"].includes(e.kind) ? e.kind : "school",
          contact: String(e.contact ?? "").trim().slice(0, 120) || null, notes: String(e.notes ?? "").trim().slice(0, 500) || null,
          commission_pct: Math.max(0, Math.min(100, Number(e.commission_pct) || 0)), active: e.active !== false,
          user_id: typeof e.user_id === "string" && UUID.test(e.user_id) ? e.user_id : null };
        const linkErr = (m: string) => /duplicate|unique/i.test(m) ? "That account is already linked to another employee." : m;
        if (!row.name) return json({ error: "Add the employee's name." }, 400);
        if (typeof e.id === "string" && UUID.test(e.id)) {
          const { error } = await db.from("employees").update(row).eq("id", e.id); if (error) return json({ error: linkErr(error.message) }, 400);
          await log("employee_save", null, { id: e.id, name: row.name }); return json({ ok: true, id: e.id });
        }
        const { data, error } = await db.from("employees").insert(row).select("id").single(); if (error) return json({ error: linkErr(error.message) }, 400);
        await log("employee_add", null, { id: data.id, name: row.name }); return json({ ok: true, id: data.id });
      }
      case "emp_delete": {
        const eid = String(body.empId ?? ""); if (!UUID.test(eid)) return json({ error: "bad_request" }, 400);
        const { error } = await db.from("employees").delete().eq("id", eid); if (error) throw error;
        await log("employee_delete", null, { id: eid }); return json({ ok: true });
      }
      case "code_save": {
        const c = body.code ?? {};
        const code = String(c.code ?? "").trim().toUpperCase();
        if (!/^[A-Z0-9_-]{3,20}$/.test(code)) return json({ error: "Codes are 3 to 20 letters, numbers, - or _ (for example LEA10)." }, 400);
        const price = Math.round(Number(c.price) * 100) / 100;
        if (!Number.isFinite(price) || price < 0 || price >= 1000) return json({ error: "Enter a valid price." }, 400);
        const exp = c.expires_at ? new Date(c.expires_at) : null;
        if (exp && isNaN(exp.getTime())) return json({ error: "Enter a valid end date." }, 400);
        const maxUses = c.max_uses ? clamp(c.max_uses, 1, 100000, 0) : null;
        const emp = typeof c.employee_id === "string" && UUID.test(c.employee_id) ? c.employee_id : null;
        const row = { code, price, expires_at: exp ? exp.toISOString() : null, max_uses: maxUses || null, employee_id: emp, active: c.active !== false };
        if (c.isNew) {
          const { error } = await db.from("promo_codes").insert(row);
          if (error) return json({ error: /duplicate|unique/i.test(error.message) ? "That code already exists." : error.message }, 400);
        } else { const { error } = await db.from("promo_codes").update(row).eq("code", code); if (error) throw error; }
        await log(c.isNew ? "code_add" : "code_save", null, row); return json({ ok: true });
      }
      case "code_delete": {
        const code = String(body.codeId ?? "").toUpperCase();
        const { count } = await db.from("code_uses").select("id", { count: "exact", head: true }).eq("code", code);
        if ((count ?? 0) > 0) return json({ error: "Students already used this code, so it is kept for the tracker. Turn it off instead." }, 400);
        const { error } = await db.from("promo_codes").delete().eq("code", code); if (error) throw error;
        await log("code_delete", null, { code }); return json({ ok: true });
      }
      case "payout_add": {
        const eid = String(body.empId ?? ""); const amount = Math.round(Number(body.amount) * 100) / 100;
        if (!UUID.test(eid) || !(amount > 0)) return json({ error: "Enter an amount above 0." }, 400);
        const { error } = await db.from("employee_payouts").insert({ employee_id: eid, amount, note: String(body.note ?? "").slice(0, 200) || null }); if (error) throw error;
        await log("payout_add", null, { employee: eid, amount }); return json({ ok: true });
      }
      case "payout_delete": {
        const pid = Number(body.payoutId); if (!Number.isInteger(pid)) return json({ error: "bad_request" }, 400);
        const { error } = await db.from("employee_payouts").delete().eq("id", pid); if (error) throw error;
        await log("payout_delete", null, { id: pid }); return json({ ok: true });
      }
      case "code_paid": {
        const uid = need();
        const { data: cu } = await db.from("code_uses").select("id, code, status").eq("user_id", uid).order("created_at", { ascending: false }).limit(1).maybeSingle();
        if (!cu) return json({ error: "This student hasn't used a code." }, 400);
        if (cu.status === "paid") return json({ error: "Already marked as paid." }, 400);
        const { data: pc } = await db.from("promo_codes").select("price").eq("code", cu.code).single();
        const now = new Date();
        const { error } = await db.from("code_uses").update({ status: "paid", amount: pc?.price ?? null, paid_at: now.toISOString() }).eq("id", cu.id); if (error) throw error;
        const { data: pe } = await db.from("promo_codes").select("employee_id").eq("code", cu.code).maybeSingle();
        await db.from("sales").insert({ user_id: uid, amount: pc?.price ?? 0, plan: "month", months: 1, method: "whish", code: cu.code, employee_id: pe?.employee_id ?? null });
        const { data: p } = await db.from("profiles").select("plan, pro_until").eq("id", uid).single();
        const base = p?.plan === "pro" && p.pro_until && Date.parse(p.pro_until) > now.getTime() ? Date.parse(p.pro_until) : now.getTime();
        const until = new Date(base + 30.44 * 86400_000).toISOString();
        const { error: e2 } = await db.from("profiles").update({ plan: "pro", pro_until: until }).eq("id", uid); if (e2) throw e2;
        await log("code_paid", uid, { code: cu.code, amount: pc?.price ?? null, pro_until: until }); return json({ ok: true, pro_until: until });
      }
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
      case "clear_profile": {
        const { error } = await db.from("profiles").update({ bio: null, avatar_url: null, public_profile: false }).eq("id", need());
        if (error) throw error;
        await db.storage.from("avatars").remove([`${id}/avatar.jpg`]);
        await log("clear_profile", id); return json({ ok: true });
      }
      case "set_username": {
        const u = String(body.username ?? "").trim().toLowerCase();
        if (!/^[a-z0-9_.]{3,20}$/.test(u)) return json({ error: "Usernames are 3 to 20 characters: letters, numbers, dots and underscores." }, 400);
        const { error } = await db.from("profiles").update({ username: u }).eq("id", need());
        if (error) return json({ error: /unique|duplicate/i.test(error.message) ? "That username is taken." : error.message }, 400);
        await log("set_username", id, { username: u }); return json({ ok: true });
      }
      case "set_role": {
        const r = body.role == null || body.role === "" ? null : String(body.role);
        if (r !== null && !["admin", "developer", "founder", "cofounder"].includes(r)) return json({ error: "Unknown role." }, 400);
        const { error } = await db.from("profiles").update({ role: r }).eq("id", need());
        if (error) throw error;
        await log("set_role", id, { role: r }); return json({ ok: true });
      }
      case "blog_list": { const { data, error } = await db.from("blog_posts").select("*").order("created_at", { ascending: false }); if (error) throw error; return json(data); }
      case "blog_save": {
        const p = body.post ?? {};
        const slug = String(p.slug ?? "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
        const title = String(p.title ?? "").trim().slice(0, 140);
        if (slug.length < 3 || title.length < 3) return json({ error: "Add a title and a link name of at least 3 characters." }, 400);
        const published = !!p.published;
        const row: Record<string, unknown> = {
          slug, title, excerpt: String(p.excerpt ?? "").slice(0, 300), body: String(p.body ?? "").slice(0, 40000),
          tag: String(p.tag ?? "Study tips").slice(0, 30) || "Study tips", emoji: String(p.emoji ?? "📚").slice(0, 8) || "📚",
          lang: ["en", "fr", "ar"].includes(p.lang) ? p.lang : "en", author: String(p.author ?? "Darresni team").slice(0, 60) || "Darresni team",
          minutes: clamp(p.minutes, 1, 60, 4), published, updated_at: new Date().toISOString(),
        };
        const pid = Number(p.id);
        if (Number.isInteger(pid) && pid > 0) {
          const { data: old } = await db.from("blog_posts").select("published_at").eq("id", pid).single();
          if (published && !old?.published_at) row.published_at = new Date().toISOString();
          const { error } = await db.from("blog_posts").update(row).eq("id", pid);
          if (error) return json({ error: /unique|duplicate/i.test(error.message) ? "Another post already uses that link name." : error.message }, 400);
          await log("blog_save", null, { id: pid, slug, published }); return json({ ok: true, id: pid });
        }
        if (published) row.published_at = new Date().toISOString();
        const { data, error } = await db.from("blog_posts").insert(row).select("id").single();
        if (error) return json({ error: /unique|duplicate/i.test(error.message) ? "Another post already uses that link name." : error.message }, 400);
        await log("blog_save", null, { id: data.id, slug, published }); return json({ ok: true, id: data.id });
      }
      case "blog_delete": {
        const pid = Number(body.postId);
        if (!Number.isInteger(pid)) return json({ error: "bad_request" }, 400);
        const { error } = await db.from("blog_posts").delete().eq("id", pid);
        if (error) throw error;
        await log("blog_delete", null, { id: pid }); return json({ ok: true });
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

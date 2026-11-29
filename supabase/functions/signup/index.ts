// Darresni signup: creates an account that is already confirmed (no email link needed),
// gives it a unique username, respects the "signups enabled" setting, and limits sign-ups per IP.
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const { data: s } = await db.from("app_settings").select("data").eq("id", 1).single();
    if (s?.data?.signups_enabled === false) return json({ error: "Sign-ups are closed for now. Please try again later." }, 403);

    const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
    const bucket = "signup:" + ip;
    const { count } = await db.from("rate_hits").select("id", { count: "exact", head: true }).eq("bucket", bucket).gte("at", new Date(Date.now() - 3600_000).toISOString());
    if ((count ?? 0) >= 10) return json({ error: "Too many sign-ups from this network. Try again in an hour." }, 429);

    const body = await req.json().catch(() => null);
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    const name = String(body?.name ?? "").trim().slice(0, 80);
    const username = String(body?.username ?? "").trim().toLowerCase();
    if (!name) return json({ error: "Please enter your name." }, 400);
    if (!/^[a-z0-9_.]{3,20}$/.test(username)) return json({ error: "Usernames are 3 to 20 characters: letters, numbers, dots and underscores.", field: "username" }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Please use a valid email address." }, 400);
    if (password.length < 6) return json({ error: "Your password needs at least 6 characters." }, 400);

    const { data: av } = await db.rpc("username_available", { p: username });
    if (!av?.ok) return json({ error: av?.reason === "reserved" ? "That username is reserved. Try another one." : av?.reason === "taken" ? "That username is taken. Try another one." : "Usernames are 3 to 20 characters: letters, numbers, dots and underscores.", field: "username" }, 409);

    const { data: made, error } = await db.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { name, username } });
    if (error) {
      const m = String(error.message || "");
      if (/already|registered|exists/i.test(m) && !/database/i.test(m)) return json({ error: "This email already has an account. Log in instead." }, 409);
      if (/database|unique|duplicate/i.test(m)) return json({ error: "That username was just taken. Try another one.", field: "username" }, 409);
      console.error("signup", error);
      return json({ error: "Could not create the account. Please try again." }, 400);
    }
    // Make sure the username really landed (the trigger skips names it cannot use)
    const { data: prof } = await db.from("profiles").select("username").eq("id", made.user!.id).single();
    if (!prof?.username) {
      await db.auth.admin.deleteUser(made.user!.id);
      return json({ error: "That username was just taken. Try another one.", field: "username" }, 409);
    }
    await db.from("rate_hits").insert({ bucket });
    return json({ ok: true, username: prof.username });
  } catch (e) {
    console.error("signup", e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});

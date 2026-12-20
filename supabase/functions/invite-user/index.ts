// Supabase Edge Function: invite-user
//
// Invites a new staff member by email and assigns them a role, or changes
// the role of an existing login. Only an Admin or Chairman can call this -
// the caller's role is re-checked here with the service role key.
//
// Tightened December 2026. Before this:
//   - an Admin/Chairman could change their OWN role here (the database's
//     "no self role change" trigger doesn't fire for the service role key);
//   - the invite link could point anywhere (caller-chosen redirectTo);
//   - any website could call it (CORS *), raw errors were returned, and an
//     existing login was only found if it was among the first 50 users;
//   - role changes weren't written to the audit log.
// Now: no self changes, redirect only to the Club Management app, CORS for
// the app only, every page of users searched, generic errors, and each
// invite or role change audited (including when the login already belongs
// to a parent or supporter, so it can be reviewed).
//
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are
// provided automatically by Supabase to every Edge Function.
//
// Deploy with:
//   supabase functions deploy invite-user

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const ADMIN_ROLES = ["admin", "chairman"];
const ASSIGNABLE_ROLES = ["admin", "treasurer", "coach", "referee", "chairman"];
const EMAIL_RE = /^[^\s@,;<>"'()\\]+@[^\s@,;<>"'()\\]+\.[^\s@,;<>"'()\\]+$/;

const ALLOWED_ORIGINS = ["https://garlandalefc.vercel.app", "http://localhost:5173", "http://127.0.0.1:5173"];
const PREVIEW_ORIGIN_RE = /^https:\/\/garlandalefc-[a-z0-9-]+\.vercel\.app$/;
const isAllowedOrigin = (o: string) => ALLOWED_ORIGINS.includes(o) || PREVIEW_ORIGIN_RE.test(o);

function corsHeaders(req: Request) {
  const origin = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

// The invite link only ever goes back to the Club Management app.
function safeRedirect(raw: unknown) {
  try {
    const origin = new URL(String(raw || "")).origin;
    return isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0];
  } catch {
    return ALLOWED_ORIGINS[0];
  }
}

// listUsers() is paginated, so walk every page.
// deno-lint-ignore no-explicit-any
async function findUserByEmail(admin: any, email: string) {
  const target = email.toLowerCase();
  const perPage = 1000;
  for (let page = 1; page < 100; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const users = data?.users || [];
    // deno-lint-ignore no-explicit-any
    const hit = users.find((u: any) => (u.email || "").toLowerCase() === target);
    if (hit) return hit;
    if (users.length < perPage) return null;
  }
  return null;
}

Deno.serve(async (req) => {
  const CORS = corsHeaders(req);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const callerClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: callerData, error: callerErr } = await callerClient.auth.getUser();
    if (callerErr || !callerData?.user) return json({ error: "Not authenticated." }, 401);

    const admin = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: me } = await admin.from("staff").select("role, email").eq("user_id", callerData.user.id).maybeSingle();
    if (!me || !ADMIN_ROLES.includes(me.role)) {
      return json({ error: "Only an Admin or Chairman can invite new staff." }, 403);
    }

    let body: Record<string, unknown>;
    try { body = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const role = String(body.role || "");
    if (!EMAIL_RE.test(email) || email.length > 254 || !ASSIGNABLE_ROLES.includes(role)) {
      return json({ error: "Missing or invalid 'email'/'role'." }, 400);
    }
    if (email === String(callerData.user.email || "").toLowerCase()) {
      return json({ error: "You can't change your own role. Ask another Admin." }, 403);
    }

    // Existing login? Then (re)assign the role; otherwise send an invite.
    let userId: string;
    let existingAccount = false;
    const existing = await findUserByEmail(admin, email);
    if (existing) {
      userId = existing.id;
      existingAccount = true;
    } else {
      const { data: inviteData, error: inviteErr } = await admin.auth.admin.inviteUserByEmail(email, {
        redirectTo: safeRedirect(body.redirectTo),
      });
      if (inviteErr || !inviteData?.user) {
        console.error("invite-user: inviteUserByEmail failed", inviteErr);
        return json({ error: "Could not send the invite - please try again." }, 500);
      }
      userId = inviteData.user.id;
    }
    if (userId === callerData.user.id) {
      return json({ error: "You can't change your own role. Ask another Admin." }, 403);
    }

    const [{ data: before }, { count: guardianLinks }, { count: supporterRows }] = await Promise.all([
      admin.from("staff").select("role").eq("user_id", userId).maybeSingle(),
      admin.from("guardian_players").select("player_id", { count: "exact", head: true }).eq("auth_user_id", userId),
      admin.from("supporters").select("auth_user_id", { count: "exact", head: true }).eq("auth_user_id", userId),
    ]);

    const { error: upsertErr } = await admin.from("staff").upsert({ user_id: userId, email, role }, { onConflict: "user_id" });
    if (upsertErr) {
      console.error("invite-user: staff upsert failed", upsertErr);
      return json({ error: "Could not save the staff role - please try again." }, 500);
    }

    const { error: auditErr } = await admin.from("audit_log").insert({
      table_name: "staff",
      action: before ? "UPDATE" : "INSERT",
      old_data: before ? { user_id: userId, email, role: before.role } : null,
      new_data: {
        user_id: userId, email, role,
        existing_account: existingAccount,
        also_guardian: (guardianLinks ?? 0) > 0,
        also_supporter: (supporterRows ?? 0) > 0,
        via: "invite-user",
      },
      changed_by: callerData.user.id,
      changed_by_email: me.email,
    });
    if (auditErr) console.error("invite-user: audit log write failed", auditErr);

    return json({ success: true, existingAccount });
  } catch (err) {
    console.error("invite-user: unexpected error", err);
    return json({ error: "Something went wrong inviting this person - please try again." }, 500);
  }
});

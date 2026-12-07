import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const hash = async (value: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
const token = () => {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);
  try {
    const auth = req.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ")) return json({ error: "Entre novamente na sua conta." }, 401);
    const url = Deno.env.get("SUPABASE_URL")!;
    const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const client = createClient(url, anon, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: { user }, error: authError } = await client.auth.getUser(auth.slice(7));
    if (authError || !user?.email) return json({ error: "Não foi possível validar sua conta." }, 401);

    const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
    const rawToken = token();
    const tokenHash = await hash(rawToken);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const { data: existing } = await admin.from("mcf_account_deletion_requests")
      .select("id").eq("user_id", user.id).eq("status", "pending").maybeSingle();
    let saveError;
    if (existing) {
      const result = await admin.from("mcf_account_deletion_requests")
        .update({ token_hash: tokenHash, requested_at: new Date().toISOString(), expires_at: expiresAt })
        .eq("id", existing.id);
      saveError = result.error;
    } else {
      const result = await admin.from("mcf_account_deletion_requests")
        .insert({ user_id: user.id, token_hash: tokenHash, expires_at: expiresAt, status: "pending" });
      saveError = result.error;
    }
    if (saveError) throw saveError;

    const baseUrl = "https://meu-controle-financas.pages.dev";
    const cancelUrl = baseUrl + "/cancel-account-deletion?token=" + encodeURIComponent(rawToken);
    const accountName = String(user.user_metadata?.full_name || user.email.split("@")[0]).trim();
    const confirmUrl = baseUrl + "/confirm-account-deletion?token=" + encodeURIComponent(rawToken) + "&name=" + encodeURIComponent(accountName);
    const expiresText = new Date(expiresAt).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
    const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f3f5f9;color:#252a33;font-family:Arial,Helvetica,sans-serif;padding:28px 14px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:620px;background:#ffffff;border:1px solid #e2e6ee;border-radius:24px;overflow:hidden"><tr><td align="center" style="padding:34px 28px 10px"><img src="https://meu-controle-financas.pages.dev/icon.svg" width="68" height="68" alt="Meu Controle &amp; Finanças" style="display:block;width:68px;height:68px;border:0;border-radius:16px"><div style="margin-top:14px;color:#e76a2b;font-size:12px;font-weight:800;letter-spacing:2px">MEU CONTROLE &amp; FINANÇAS</div></td></tr><tr><td style="padding:18px 34px 34px"><div style="color:#e76a2b;font-size:11px;font-weight:800;letter-spacing:2px">UPCODE DIGITAL · SEGURANÇA</div><h1 style="font-size:28px;line-height:1.2;color:#292d35;margin:16px 0 14px">Solicitação de exclusão recebida</h1><p style="font-size:16px;line-height:1.7;color:#626b78;margin:0 0 18px">Recebemos uma solicitação para excluir sua conta do <strong>Meu Controle &amp; Finanças</strong>.</p><p style="font-size:16px;line-height:1.7;color:#292d35;font-weight:700;margin:0 0 18px">Se você não cancelar esta solicitação nas próximas 24 horas, sua conta e todos os seus dados financeiros serão excluídos permanentemente.</p><p style="font-size:15px;line-height:1.7;color:#626b78;margin:0">Prazo previsto: <strong style="color:#292d35">${expiresText}</strong> (horário de Brasília).</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:28px"><tr><td align="center"><a href="${cancelUrl}" style="display:inline-block;min-width:220px;box-sizing:border-box;text-align:center;background:#ed762f;color:#ffffff;text-decoration:none;font-size:16px;font-weight:800;padding:17px 22px;border-radius:14px">CANCELAR EXCLUSÃO</a></td></tr><tr><td height="14"></td></tr><tr><td align="center"><a href="${confirmUrl}" style="display:inline-block;min-width:220px;box-sizing:border-box;text-align:center;background:#c62828;color:#ffffff;text-decoration:none;font-size:16px;font-weight:800;padding:17px 22px;border-radius:14px">CONFIRMAR EXCLUSÃO</a></td></tr></table><p style="font-size:13px;line-height:1.7;color:#7b8492;margin:26px 0 0">Ao clicar em <strong>Confirmar exclusão</strong>, você verá uma última confirmação antes de autorizar a exclusão permanente. O link é pessoal e não deve ser compartilhado.</p><hr style="border:0;border-top:1px solid #e2e6ee;margin:28px 0"><p style="font-size:13px;color:#7b8492;margin:0">Meu Controle &amp; Finanças · UPCODE Digital</p></td></tr></table></td></tr></table></body></html>`;
    const mail = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": "Bearer " + Deno.env.get("RESEND_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({
        from: "UPCODE Digital <nao-responda@send.upcodedigital.com.br>",
        to: [user.email],
        subject: "Confirme sua solicitação de exclusão da conta",
        html,
      }),
    });
    if (!mail.ok) {
      const detail = await mail.text();
      await admin.from("mcf_account_deletion_requests").update({ status: "cancelled" }).eq("user_id", user.id).eq("status", "pending");
      console.error("Resend error", mail.status, detail);
      return json({ error: "Não foi possível enviar o e-mail. Verifique se o domínio remetente está validado no Resend." }, 502);
    }
    return json({ success: true, expiresAt });
  } catch (error) {
    console.error(error);
    return json({ error: error instanceof Error ? error.message : "Não foi possível solicitar a exclusão." }, 400);
  }
});
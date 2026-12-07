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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Método não permitido." }, 405);
  try {
    const { token } = await req.json();
    if (typeof token !== "string" || token.length < 30 || token.length > 200) {
      return json({ error: "Link inválido ou expirado." }, 400);
    }
    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false, autoRefreshToken: false } }
    );
    const { data, error } = await admin.from("mcf_account_deletion_requests")
      .update({ expires_at: new Date().toISOString() })
      .eq("token_hash", await hash(token))
      .eq("status", "pending")
      .gt("expires_at", new Date().toISOString())
      .select("id")
      .maybeSingle();
    if (error) throw error;
    if (!data) return json({ error: "Este link já foi utilizado, cancelado ou expirou." }, 410);
    return json({ success: true, message: "Exclusão confirmada. O processamento será concluído em instantes." });
  } catch (error) {
    console.error(error);
    return json({ error: "Não foi possível confirmar a exclusão. Tente novamente." }, 400);
  }
});
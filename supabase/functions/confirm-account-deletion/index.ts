import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json"}});
const hex=(bytes:Uint8Array)=>Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
const hash=async(value:string)=>hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))));
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return json({error:"Método não permitido."},405);
 try{
  const {token}=await req.json();
  if(typeof token!=="string"||token.length<30||token.length>200)return json({error:"Link inválido ou expirado."},400);
  const admin=createClient(Deno.env.get("SUPABASE_URL")!,Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:request,error:requestError}=await admin.from("mcf_account_deletion_requests").update({status:"confirmed",expires_at:new Date().toISOString()}).eq("token_hash",await hash(token)).eq("status","pending").gt("expires_at",new Date().toISOString()).select("id,user_id").maybeSingle();
  if(requestError)throw requestError;
  if(!request)return json({error:"Este link já foi utilizado, cancelado ou expirou."},410);
  const userId=request.user_id;
  const ownedTables=["mcf_bills","mcf_notification_history","mcf_push_subscriptions","mcf_shopping_items","mcf_shopping_price_history","mcf_support_read_state","mcf_support_messages","mcf_user_data","mcf_user_entitlements"];
  for(const table of ownedTables){
   const {error}=await admin.from(table).delete().eq("user_id",userId);
   if(error){console.error("Falha ao excluir dados da tabela",table,error);return json({error:"Não foi possível concluir a exclusão dos dados. Entre em contato com o suporte."},500);}
  }
  const {error:deleteUserError}=await admin.auth.admin.deleteUser(userId);
  if(deleteUserError){console.error("Falha ao excluir usuário Auth",deleteUserError);return json({error:"Os dados foram removidos, mas não foi possível excluir o acesso da conta. Entre em contato com o suporte."},500);}
  await admin.from("mcf_account_deletion_requests").delete().eq("id",request.id);
  return json({success:true,deleted:true,message:"Conta e dados excluídos permanentemente."});
 }catch(error){console.error(error);return json({error:"Não foi possível confirmar a exclusão. Tente novamente."},400);}
});
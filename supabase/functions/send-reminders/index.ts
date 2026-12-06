import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const cronSecret = Deno.env.get("CRON_SECRET")!;
const vapidPublicKey = Deno.env.get("VAPID_PUBLIC_KEY")!;
const vapidPrivateKey = Deno.env.get("VAPID_PRIVATE_KEY")!;
const vapidSubject = Deno.env.get("VAPID_SUBJECT") || "https://github.com/thallesinvestimentosoficial-cmd/meu-controle-financas";
const supabase = createClient(supabaseUrl, serviceRoleKey);

function localDate(date: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(date);
}
function addDays(dateString: string, amount: number) {
  const date = new Date(dateString + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}
function daysBetween(start: string, end: string) {
  return Math.round((Date.parse(end + "T00:00:00Z") - Date.parse(start + "T00:00:00Z")) / 86400000);
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  if (!cronSecret || request.headers.get("x-cron-secret") !== cronSecret) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!supabaseUrl || !serviceRoleKey || !vapidPublicKey || !vapidPrivateKey) {
    return Response.json({ error: "Push environment is incomplete" }, { status: 500 });
  }

  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
  const today = localDate(new Date());
  const inThreeDays = addDays(today, 3);
  const [{ data: bills, error: billsError }, { data: subscriptions, error: subscriptionsError }] = await Promise.all([
    supabase.from("mcf_bills").select("user_id,bill_id,bill_data"),
    supabase.from("mcf_push_subscriptions").select("id,user_id,subscription")
  ]);
  if (billsError || subscriptionsError) {
    return Response.json({ error: billsError?.message || subscriptionsError?.message }, { status: 500 });
  }

  const subscriptionsByUser = new Map<string, any[]>();
  for (const row of subscriptions || []) {
    const list = subscriptionsByUser.get(row.user_id) || [];
    list.push(row);
    subscriptionsByUser.set(row.user_id, list);
  }

  let created = 0;
  let delivered = 0;
  for (const row of bills || []) {
    const bill = row.bill_data || {};
    const schedule = Array.isArray(bill.schedule) ? bill.schedule : [{
      number: 1, dueDate: bill.dueDate, amount: bill.totalAmount, paidAmount: 0, status: "pending"
    }];
    for (const installment of schedule) {
      if (!installment?.dueDate || installment.status === "paid") continue;
      const dueDate = String(installment.dueDate);
      let kind = "";
      let title = "";
      let body = "";
      if (dueDate === inThreeDays) {
        kind = "three-days";
        title = "Conta vence em 3 dias";
        body = `${bill.name || "Sua conta"} vence em ${new Date(dueDate + "T12:00:00").toLocaleDateString("pt-BR")}.`;
      } else if (dueDate === today) {
        kind = "due-today";
        title = "Conta vence hoje";
        body = `${bill.name || "Sua conta"} vence hoje. Confira o pagamento.`;
      } else if (dueDate < today) {
        kind = "overdue";
        const lateDays = daysBetween(dueDate, today);
        title = "Você tem uma conta atrasada";
        body = `${bill.name || "Sua conta"} está atrasada há ${lateDays} dia(s). Confira no aplicativo.`;
      }
      if (!kind) continue;

      const notificationKey = `bill:${row.bill_id}:installment:${installment.number || 1}:${kind}:${today}`;
      const { error: insertError } = await supabase.from("mcf_notification_history").insert({
        user_id: row.user_id,
        notification_key: notificationKey,
        title,
        body,
        payload: { billId: row.bill_id, dueDate, kind, url: "/" }
      });
      if (insertError) {
        if (insertError.code === "23505") continue;
        console.error("Notification history insert failed", insertError.message);
        continue;
      }
      created++;

      for (const subscriptionRow of subscriptionsByUser.get(row.user_id) || []) {
        try {
          await webpush.sendNotification(subscriptionRow.subscription, JSON.stringify({
            title, body, tag: notificationKey, url: "/"
          }));
          delivered++;
        } catch (error) {
          const statusCode = Number((error as any)?.statusCode || 0);
          if (statusCode === 404 || statusCode === 410) {
            await supabase.from("mcf_push_subscriptions").delete().eq("id", subscriptionRow.id);
          } else {
            console.error("Push delivery failed", statusCode, (error as Error).message);
          }
        }
      }
    }
  }
  return Response.json({ ok: true, date: today, notificationsCreated: created, pushDeliveries: delivered });
});
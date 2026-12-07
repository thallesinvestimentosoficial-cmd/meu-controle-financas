import { createClient } from '@supabase/supabase-js';
import './style.css';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;
const rawLocalStorage = window.localStorage;
const LEGACY_STORAGE_OWNER_KEY = 'mcf-legacy-storage-owner-email';
if (!rawLocalStorage.getItem(LEGACY_STORAGE_OWNER_KEY)) {
  const legacyEmail = rawLocalStorage.getItem('mcf-user-email');
  if (legacyEmail) rawLocalStorage.setItem(LEGACY_STORAGE_OWNER_KEY, legacyEmail.trim().toLowerCase());
}
let activeDataUserId = null;
let initializedDataUserId = null;
const pendingUserDataWrites = new Map();
const pendingUserDataDeletes = new Map();
let userDataFlushTimer = null;
const globalStorageKeys = new Set(['mcf-user-email']);
// These records already have dedicated, user-scoped synchronization in mcf_bills.
const dedicatedCloudStorageKeys = new Set(['mcf-bills', 'mcf-daily-expenses']);
function scopedStorageKey(key) {
  const value = String(key);
  if (!value.startsWith('mcf-') || globalStorageKeys.has(value)) return value;
  return 'mcf-user:' + (activeDataUserId || 'guest') + ':' + value;
}
function scheduleUserDataFlush(userId) {
  if (!userId || !supabase) return;
  if (userDataFlushTimer) clearTimeout(userDataFlushTimer);
  userDataFlushTimer = setTimeout(() => { userDataFlushTimer = null; flushUserDataWrites(userId); }, 300);
}
async function flushUserDataWrites(userId = activeDataUserId) {
  if (!supabase || !userId) return;
  const writes = [...pendingUserDataWrites.entries()].filter(([, item]) => item.userId === userId);
  const deletes = [...pendingUserDataDeletes.entries()].filter(([, item]) => item.userId === userId);
  if (!writes.length && !deletes.length) return;
  writes.forEach(([key]) => pendingUserDataWrites.delete(key));
  deletes.forEach(([key]) => pendingUserDataDeletes.delete(key));
  if (writes.length) {
    const rows = writes.map(([, item]) => ({ user_id: userId, data_key: item.dataKey, data_value: item.value, updated_at: new Date().toISOString() }));
    const { error } = await supabase.from('mcf_user_data').upsert(rows, { onConflict: 'user_id,data_key' });
    if (error) {
      writes.forEach(([key, item]) => pendingUserDataWrites.set(key, item));
      console.warn('Falha ao sincronizar dados pessoais:', error.message);
    }
  }
  if (deletes.length) {
    const keys = deletes.map(([, item]) => item.dataKey);
    const { error } = await supabase.from('mcf_user_data').delete().eq('user_id', userId).in('data_key', keys);
    if (error) {
      deletes.forEach(([key, item]) => pendingUserDataDeletes.set(key, item));
      console.warn('Falha ao remover dados pessoais da nuvem:', error.message);
    }
  }
}
const localStorage = {
  getItem(key) { return rawLocalStorage.getItem(scopedStorageKey(key)); },
  setItem(key, value) {
    const dataKey = String(key), storedValue = String(value), storageKey = scopedStorageKey(dataKey);
    rawLocalStorage.setItem(storageKey, storedValue);
    if (activeDataUserId && supabase && dataKey.startsWith('mcf-') && !globalStorageKeys.has(dataKey) && !dedicatedCloudStorageKeys.has(dataKey)) {
      const queueKey = activeDataUserId + '|' + dataKey;
      pendingUserDataDeletes.delete(queueKey);
      pendingUserDataWrites.set(queueKey, { userId: activeDataUserId, dataKey, value: storedValue });
      scheduleUserDataFlush(activeDataUserId);
    }
  },
  removeItem(key) {
    const dataKey = String(key), storageKey = scopedStorageKey(dataKey);
    rawLocalStorage.removeItem(storageKey);
    if (activeDataUserId && supabase && dataKey.startsWith('mcf-') && !globalStorageKeys.has(dataKey) && !dedicatedCloudStorageKeys.has(dataKey)) {
      const queueKey = activeDataUserId + '|' + dataKey;
      pendingUserDataWrites.delete(queueKey);
      pendingUserDataDeletes.set(queueKey, { userId: activeDataUserId, dataKey });
      scheduleUserDataFlush(activeDataUserId);
    }
  }
};
async function initializeUserStorage(session) {
  const user = session?.user;
  if (!user?.id || !supabase) return;
  const userId = user.id;
  if (initializedDataUserId === userId && activeDataUserId === userId) return;
  if (activeDataUserId && activeDataUserId !== userId) await flushUserDataWrites(activeDataUserId);
  activeDataUserId = userId;
  const { data: cloudRows, error } = await supabase.from('mcf_user_data').select('data_key,data_value').eq('user_id', userId);
  if (error) {
    console.warn('Não foi possível restaurar os dados pessoais da nuvem:', error.message);
    initializedDataUserId = userId;
    rawLocalStorage.setItem('mcf-user-email', user.email || '');
    return;
  }
  const cloudKeys = new Set();
  (cloudRows || []).forEach(row => {
    cloudKeys.add(row.data_key);
    if (dedicatedCloudStorageKeys.has(row.data_key)) return;
    const value = typeof row.data_value === 'string' ? row.data_value : JSON.stringify(row.data_value);
    rawLocalStorage.setItem('mcf-user:' + userId + ':' + row.data_key, value);
  });
  // Remove old generic snapshots so deleted bills cannot be resurrected on a later login.
  const { error: staleBillsError } = await supabase.from('mcf_user_data').delete().eq('user_id', userId).in('data_key', [...dedicatedCloudStorageKeys]);
  if (staleBillsError) console.warn('Não foi possível limpar cópias antigas de contas:', staleBillsError.message);
  const legacyOwner = (rawLocalStorage.getItem(LEGACY_STORAGE_OWNER_KEY) || '').trim().toLowerCase();
  const currentEmail = (user.email || '').trim().toLowerCase();
  const isFreshSignup = user.user_metadata?.mcf_fresh_account === true;
  if (!isFreshSignup && legacyOwner && currentEmail && legacyOwner === currentEmail) {
    const legacyKeys = [];
    for (let i = 0; i < rawLocalStorage.length; i++) {
      const key = rawLocalStorage.key(i);
      if (key && key.startsWith('mcf-') && key !== 'mcf-user-email' && key !== LEGACY_STORAGE_OWNER_KEY && !key.startsWith('mcf-user:')) legacyKeys.push(key);
    }
    const migratedRows = [];
    legacyKeys.forEach(key => {
      if (cloudKeys.has(key) && !dedicatedCloudStorageKeys.has(key)) return;
      const value = rawLocalStorage.getItem(key);
      if (value === null) return;
      rawLocalStorage.setItem('mcf-user:' + userId + ':' + key, value);
      if (!dedicatedCloudStorageKeys.has(key)) migratedRows.push({ user_id: userId, data_key: key, data_value: value, updated_at: new Date().toISOString() });
    });
    let migrationSucceeded = true;
    if (migratedRows.length) {
      const { error: migrationError } = await supabase.from('mcf_user_data').upsert(migratedRows, { onConflict: 'user_id,data_key' });
      if (migrationError) {
        migrationSucceeded = false;
        console.warn('Não foi possível migrar todos os dados locais:', migrationError.message);
      } else legacyKeys.forEach(key => rawLocalStorage.removeItem(key));
    } else {
      legacyKeys.forEach(key => rawLocalStorage.removeItem(key));
    }
    if (migrationSucceeded) rawLocalStorage.removeItem(LEGACY_STORAGE_OWNER_KEY);
  }
  rawLocalStorage.setItem('mcf-user-email', user.email || '');
  initializedDataUserId = userId;
}
const VAPID_PUBLIC_KEY = 'BKyyNwhxX7kTNMs0BupvI62n3VlGdq-fDZ5kDVrD5OHcMO-Bay1rmaH4MkOQsxCe6Z8l8NU5HLRb576hM5mvRIY';
const APP_RELEASE_VERSION = '2026.12.07.11';
let cloudSyncUser = null;
let userNotificationRealtimeChannel = null;
let userNotificationRealtimeUserId = null;
let serviceWorkerReady = null;
let serviceWorkerMessageBound = false;
function decodeBase64Url(value) {
  const padded = value + '='.repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}
async function registerAppServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  if (!serviceWorkerReady) serviceWorkerReady = navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready);
  if (!serviceWorkerMessageBound) {
    navigator.serviceWorker.addEventListener('message', event => { if (event.data?.type === 'OPEN_NOTIFICATIONS') showNotificationsPage(); });
    serviceWorkerMessageBound = true;
  }
  return serviceWorkerReady;
}
async function publishAppUpdateNotice(session){
  const user=session?.user;
  if(!supabase||!user?.id)return;
  const key='mcf-seen-app-release-'+user.id;
  if(localStorage.getItem(key)===APP_RELEASE_VERSION)return;
  const title='Nova atualização pra você';
  const body='O aplicativo foi atualizado para a versão '+APP_RELEASE_VERSION+'. Toque em “Atualizar agora” para carregar as novidades.';
  const {error}=await supabase.from('mcf_notification_history').insert({user_id:user.id,title,body});
  if(!error){
    localStorage.setItem(key,APP_RELEASE_VERSION);
    await refreshNotificationBadge(session);
  }else console.warn('Não foi possível registrar o aviso de atualização:',error.message);
}
async function applyAppUpdate(button){
  if(button){button.disabled=true;button.textContent='Atualizando...';}
  try{
    if('serviceWorker' in navigator){
      const registration=await registerAppServiceWorker();
      if(registration){
        await registration.update();
        const worker=registration.installing||registration.waiting;
        if(worker&&worker.state!=='activated'){
          await new Promise(resolve=>{
            const done=()=>{if(worker.state==='activated'||worker.state==='redundant'){worker.removeEventListener('statechange',done);resolve();}};
            worker.addEventListener('statechange',done);
            setTimeout(resolve,5000);
          });
        }
      }
    }
    window.location.reload();
  }catch(error){
    console.warn('Falha ao atualizar o aplicativo:',error);
    window.location.reload();
  }
}
async function persistBills(bills) {
  localStorage.setItem('mcf-bills', JSON.stringify(bills));
  if (!supabase) return;
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    const rows = bills.map(b => ({ user_id: user.id, bill_id: String(b.id), bill_data: b, updated_at: new Date().toISOString() }));
    if (rows.length) {
      const { error } = await supabase.from('mcf_bills').upsert(rows, { onConflict: 'user_id,bill_id' });
      if (error) throw error;
    }
  } catch (error) { console.warn('Falha ao sincronizar contas:', error.message); }
}
async function deleteBillRecord(id) {
  const all = JSON.parse(localStorage.getItem('mcf-bills') || '[]');
  localStorage.setItem('mcf-bills', JSON.stringify(all.filter(b => String(b.id) !== String(id))));
  if (!supabase) return;
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    const { error } = await supabase.from('mcf_bills').delete().eq('user_id', user.id).eq('bill_id', String(id));
    if (error) throw error;
  } catch (error) { console.warn('Falha ao excluir registro:', error.message); }
}
async function syncBillsFromCloud(session) {
  if (!supabase || !session?.user?.id || cloudSyncUser === session.user.id) return;
  const userId = session.user.id;
  const localBills = JSON.parse(localStorage.getItem('mcf-bills') || '[]');
  const { data, error } = await supabase.from('mcf_bills').select('bill_data').eq('user_id', userId);
  if (error) { console.warn('Não foi possível carregar as contas da nuvem:', error.message); return; }
  const cloudRows = data || [];
  const cloudBills = cloudRows.map(row => row.bill_data).filter(b => b && !b.isDailyExpense);
  const cloudDaily = cloudRows.map(row => row.bill_data).filter(b => b && b.isDailyExpense);
  const merged = new Map(cloudBills.map(bill => [String(bill.id), bill]).filter(([id]) => id));
  localBills.forEach(bill => { if (!merged.has(String(bill.id))) merged.set(String(bill.id), bill); });
  const bills = [...merged.values()];
  localStorage.setItem('mcf-bills', JSON.stringify(bills));
  const localDaily = JSON.parse(localStorage.getItem('mcf-daily-expenses') || '[]');
  const dailyMap = new Map(cloudDaily.map(item => [String(item.id), item]).filter(([id]) => id));
  localDaily.forEach(item => { if (!dailyMap.has(String(item.id))) dailyMap.set(String(item.id), item); });
  const dailyExpenses = [...dailyMap.values()];
  localStorage.setItem('mcf-daily-expenses', JSON.stringify(dailyExpenses));
  const rows = [...bills.map(b => ({ user_id: userId, bill_id: String(b.id), bill_data: b, updated_at: new Date().toISOString() })), ...dailyExpenses.map(item => ({ user_id: userId, bill_id: 'daily-' + String(item.id), bill_data: item, updated_at: new Date().toISOString() }))];
  if (rows.length) {
    const { error: writeError } = await supabase.from('mcf_bills').upsert(rows, { onConflict: 'user_id,bill_id' });
    if (writeError) console.warn('Não foi possível sincronizar os lançamentos para a nuvem:', writeError.message);
  }
  cloudSyncUser = userId;
}
async function enablePushNotifications() {
  if (!supabase) throw new Error('O acesso ao Supabase ainda não está configurado.');
  if (!('Notification' in window) || !('PushManager' in window) || !('serviceWorker' in navigator)) throw new Error('Este navegador não oferece suporte a notificações Push.');
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isIOS && !isStandalone) throw new Error('No iPhone, primeiro adicione o aplicativo à Tela de Início e abra pelo ícone. Depois ative as notificações.');
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('A permissão de notificações não foi concedida no aparelho.');
  const registration = await registerAppServiceWorker();
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeBase64Url(VAPID_PUBLIC_KEY) });
  const { data: { user }, error: userError } = await supabase.auth.getUser();
  if (userError || !user) throw new Error('Entre na sua conta antes de ativar as notificações.');
  const json = subscription.toJSON();
  const { error } = await supabase.from('mcf_push_subscriptions').upsert({ user_id: user.id, endpoint: json.endpoint, subscription: json }, { onConflict: 'user_id,endpoint' });
  if (error) throw error;
  localStorage.setItem('mcf-notifications', 'true');
}
async function disablePushNotifications() {
  try {
    const registration = await registerAppServiceWorker();
    const subscription = await registration?.pushManager?.getSubscription();
    if (subscription) {
      await supabase?.from('mcf_push_subscriptions').delete().eq('endpoint', subscription.endpoint);
      await subscription.unsubscribe();
    }
  } catch (error) { console.warn('Não foi possível remover a inscrição Push:', error.message); }
  localStorage.setItem('mcf-notifications', 'false');
}
async function refreshNotificationBadge(session) {
  const dot=document.querySelector('#notificationDot'), count=document.querySelector('#notificationCount');
  if(!dot||!count)return;
  let queryUser=session?.user?.id;
  if(!queryUser&&supabase){const {data}=await supabase.auth.getUser();queryUser=data?.user?.id;}
  if(!supabase||!queryUser){dot.hidden=true;count.hidden=true;return;}
  const {count:unread,error}=await supabase.from('mcf_notification_history').select('id',{count:'exact',head:true}).eq('user_id',queryUser).is('read_at',null);
  if(error){dot.hidden=true;count.hidden=true;return;}
  const total=Number(unread||0);
  dot.hidden=total===0;count.hidden=total===0;count.textContent=total>99?'99+':String(total);
  const btn=document.querySelector('#notificationsBtn');
  if(btn)btn.setAttribute('aria-label',total?('Notificações, '+total+' não lidas'):'Notificações');
}
function showSearchPage(){
  const root=document.querySelector('#modalRoot');
  root.innerHTML=`<div class="modal-backdrop search-backdrop" id="searchBackdrop"><section class="account-modal search-page"><div class="search-topline"><span class="search-orb">⌕</span><button class="modal-close" id="closeSearch" aria-label="Fechar">×</button></div><span class="modal-kicker">CENTRAL DE BUSCA · INTELIGENTE</span><h2>Encontre tudo<br><em>em segundos.</em></h2><p>Pesquise em seus débitos, gastos diários, empréstimos e investimentos.</p><label class="smart-search-field"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m16 16 5 5"/></svg><input id="smartSearchInput" type="search" placeholder="O que você está procurando?" autocomplete="off"></label><div class="search-suggestions"><span>BUSCAS RÁPIDAS</span><button type="button" data-search-term="padaria">Padaria</button><button type="button" data-search-term="CLT">CLT</button><button type="button" data-search-term="mercado">Mercado</button></div><div id="smartSearchResults" class="smart-search-results"><div class="search-empty-state"><span>⌕</span><strong>Sua busca começa aqui</strong><small>Digite um nome, categoria ou palavra-chave para localizar seus registros.</small></div></div></section></div>`;
  const close=()=>root.innerHTML='';
  root.querySelector('#closeSearch').addEventListener('click',close);
  root.querySelector('#searchBackdrop').addEventListener('click',e=>{if(e.target.id==='searchBackdrop')close();});
  const input=root.querySelector('#smartSearchInput'),results=root.querySelector('#smartSearchResults');
  const norm=value=>String(value??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const read=(key)=>{try{return JSON.parse(localStorage.getItem(key)||'[]')}catch(_){return []}};
  const moneySearch=value=>Number(value||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
  const run=()=>{
    const term=norm(input.value.trim());
    if(!term){results.innerHTML='<div class="search-empty-state">Digite uma palavra para localizar seus registros.</div>';return;}
    const records=[
      ...read('mcf-bills').map(item=>({kind:item.isLoan?'Empréstimo':'Débito',name:item.name,detail:item.isCltLoan?'Empréstimo CLT':item.isFixed?'Conta fixa':item.isInstallment?'Compra parcelada':'Conta',value:item.totalAmount,date:item.dueDate,id:item.id,source:'bill',hay:[item.name,item.category,item.isCltLoan?'CLT':'',item.isLoan?'empréstimo':'',item.paymentType].join(' ')})),
      ...read('mcf-daily-expenses').map(item=>({kind:'Gasto diário',name:item.name||item.description||item.title||'Gasto diário',detail:item.category||'Despesa',value:item.amount||item.value,date:item.date,id:item.id,source:'daily',hay:[item.name,item.description,item.title,item.category,item.note].join(' ')})),
      ...read('mcf-investments').map(item=>({kind:'Investimento',name:item.name,detail:item.bank||'Investimento',value:item.currentAmount||item.accumulatedAmount||item.totalAmount,date:item.createdAt,id:item.id,source:'investment',hay:[item.name,item.bank,item.goal,item.objective].join(' ')}))
    ].filter(item=>norm(item.hay+' '+item.kind+' '+item.detail).includes(term));
    if(!records.length){results.innerHTML='<div class="search-empty-state">Nenhum registro encontrado para <strong>'+escapeHtml(input.value.trim())+'</strong>.</div>';return;}
    results.innerHTML='<div class="search-result-count">'+records.length+' resultado(s) encontrado(s)</div>'+records.map((item,index)=>'<button type="button" class="smart-search-result" data-search-result="'+index+'"><span class="smart-search-result-icon">'+(item.kind==='Empréstimo'?'↗':item.kind==='Investimento'?'◈':item.kind==='Gasto diário'?'◉':'▤')+'</span><span class="smart-search-result-copy"><strong>'+escapeHtml(item.name||item.kind)+'</strong><small>'+escapeHtml(item.kind+' · '+item.detail)+'</small></span><span class="smart-search-result-value">'+moneySearch(item.value)+'</span></button>').join('');
    results.querySelectorAll('[data-search-result]').forEach(button=>button.addEventListener('click',()=>{const item=records[Number(button.dataset.searchResult)];if(item.source==='bill'){close();showBillDetails(item.id);}else{button.classList.add('is-selected');}}));
  };
  input.addEventListener('input',run);
  root.querySelectorAll('[data-search-term]').forEach(button=>button.addEventListener('click',()=>{input.value=button.dataset.searchTerm;run();}));
  input.focus();
}
function startUserNotificationRealtime(userId){
  if(!supabase||!userId||userNotificationRealtimeUserId===userId)return;
  if(userNotificationRealtimeChannel)supabase.removeChannel(userNotificationRealtimeChannel);
  userNotificationRealtimeUserId=userId;
  userNotificationRealtimeChannel=supabase.channel('user-notifications-'+userId)
    .on('postgres_changes',{event:'INSERT',schema:'public',table:'mcf_notification_history',filter:'user_id=eq.'+userId},()=>refreshNotificationBadge())
    .subscribe();
}
function playSupportAlert(){
  try{
    const AudioCtx=window.AudioContext||window.webkitAudioContext;
    if(!AudioCtx)return;
    const ctx=new AudioCtx(),osc=ctx.createOscillator(),gain=ctx.createGain();
    osc.type='sine';osc.frequency.setValueAtTime(880,ctx.currentTime);osc.frequency.setValueAtTime(1174,ctx.currentTime+.12);
    gain.gain.setValueAtTime(.0001,ctx.currentTime);gain.gain.exponentialRampToValueAtTime(.12,ctx.currentTime+.025);gain.gain.exponentialRampToValueAtTime(.0001,ctx.currentTime+.42);
    osc.connect(gain);gain.connect(ctx.destination);osc.start();osc.stop(ctx.currentTime+.44);osc.onended=()=>ctx.close();
  }catch(error){console.info('Som de aviso indisponível neste aparelho.',error);}
}
let supportRealtimeChannel=null;
async function startMasterSupportRealtime(){
  if(!supabase)return;
  const {data:{user}}=await supabase.auth.getUser();
  if(String(user?.email||'').toLowerCase()!=='thallesinvestimentos.oficial@gmail.com')return;
  if(supportRealtimeChannel)return;
  supportRealtimeChannel=supabase.channel('master-support-inbox')
    .on('postgres_changes',{event:'INSERT',schema:'public',table:'mcf_support_messages'},payload=>{
      playSupportAlert();
      refreshNotificationBadge();
      const toast=document.createElement('div');toast.className='support-live-toast';toast.innerHTML='<strong>✉ Novo pedido de suporte</strong><span>'+escapeHtml(payload.new?.subject||'Uma nova mensagem chegou')+'</span>';
      document.body.appendChild(toast);setTimeout(()=>toast.remove(),5200);
    }).subscribe();
}
async function showSupportPage(){
  const root=document.querySelector('#modalRoot');
  const {data:{user}}=await supabase.auth.getUser();
  if(!user){root.innerHTML='';return;}
  let activeMessageId=null;
  let supportRepliesChannel=null;
  const close=()=>{if(supportRepliesChannel)supabase.removeChannel(supportRepliesChannel);root.innerHTML='';};
  const render=async()=>{
    root.innerHTML=`<div class="modal-backdrop" id="supportBackdrop"><section class="account-modal support-page support-hub"><button class="modal-close" id="closeSupport" aria-label="Fechar">×</button><span class="modal-kicker">UPCODE · CENTRAL DE SUPORTE</span><h2>Como podemos ajudar?</h2><p>Acompanhe seus chamados e converse com nossa equipe.</p><div class="support-hub-tabs"><button type="button" class="support-tab is-active" id="showOpenTickets">Chamados em aberto</button><button type="button" class="support-tab" id="showNewTicket">＋ Criar novo chamado</button></div><div id="supportHubContent" class="support-hub-content"><div class="search-empty-state">Carregando seus chamados...</div></div></section></div>`;
    root.querySelector('#closeSupport').addEventListener('click',close);
    root.querySelector('#supportBackdrop').addEventListener('click',e=>{if(e.target.id==='supportBackdrop')close();});
    root.querySelector('#showOpenTickets').addEventListener('click',()=>renderTickets());
    root.querySelector('#showNewTicket').addEventListener('click',()=>renderComposer());
    await renderTickets();
  };
  const content=()=>root.querySelector('#supportHubContent');
  const setTab=(which)=>{root.querySelector('#showOpenTickets')?.classList.toggle('is-active',which==='tickets');root.querySelector('#showNewTicket')?.classList.toggle('is-active',which==='new');};
  supportRepliesChannel=supabase.channel('support-replies-user-'+user.id)
    .on('postgres_changes',{event:'INSERT',schema:'public',table:'mcf_support_replies',filter:'is_master=eq.true'},async payload=>{
      if(payload.new?.is_master!==true)return;
      if(activeMessageId===payload.new.message_id){await renderThread(activeMessageId);return;}
      if(content()?.querySelector('[data-open-ticket]'))await renderTickets();
    }).subscribe();
  async function renderTickets(){
    activeMessageId=null;
    if(!content())return;setTab('tickets');content().innerHTML='<div class="search-empty-state">Carregando seus chamados...</div>';
    const {data:items,error}=await supabase.from('mcf_support_messages').select('*').eq('user_id',user.id).order('updated_at',{ascending:false}).limit(50);
    if(error){content().textContent='Não foi possível carregar seus chamados: '+error.message;return;}
    const ticketIds=(items||[]).map(item=>item.id);
    let unreadByTicket=new Map();
    if(ticketIds.length){
      const [{data:replyRows,error:replyQueryError},{data:readRows,error:readQueryError}]=await Promise.all([
        supabase.from('mcf_support_replies').select('message_id,created_at').eq('is_master',true).in('message_id',ticketIds),
        supabase.from('mcf_support_read_state').select('message_id,last_read_at').eq('user_id',user.id).in('message_id',ticketIds)
      ]);
      if(replyQueryError)console.warn('Não foi possível consultar as respostas não lidas:',replyQueryError.message);
      if(readQueryError)console.warn('Não foi possível consultar a leitura dos chamados:',readQueryError.message);
      const readAtByTicket=new Map((readRows||[]).map(row=>[row.message_id,row.last_read_at]));
      unreadByTicket=new Map();
      (replyRows||[]).forEach(reply=>{
        const lastReadAt=readAtByTicket.get(reply.message_id);
        if(!lastReadAt||new Date(reply.created_at)>new Date(lastReadAt)){
          unreadByTicket.set(reply.message_id,(unreadByTicket.get(reply.message_id)||0)+1);
        }
      });
    }
    if(!items?.length){content().innerHTML='<div class="search-empty-state"><span>✉</span><strong>Nenhum chamado por aqui</strong><small>Quando precisar de ajuda, crie um chamado e acompanhe a resposta nesta área.</small><button type="button" class="app-update-now" id="emptyCreateTicket">Criar meu primeiro chamado</button></div>';content().querySelector('#emptyCreateTicket').addEventListener('click',renderComposer);return;}
    const closedStatuses=['resolvido','encerrado_automaticamente','fechado','concluido','encerrado'];
    const open=items.filter(x=>!closedStatuses.includes(String(x.status||'').toLowerCase()));
    const closed=items.filter(x=>!open.includes(x));
    content().innerHTML='<div class="support-section-label">EM ANDAMENTO · '+open.length+'</div>'+ (open.length?open.map(item=>ticketCard(item,unreadByTicket.get(item.id)||0)).join(''):'<div class="search-empty-state"><strong>Nenhum chamado em aberto</strong><small>Seus chamados respondidos ou encerrados ficam no histórico.</small></div>')+(closed.length?'<details class="support-history"><summary>Histórico de chamados · '+closed.length+'</summary>'+closed.map(item=>ticketCard(item,unreadByTicket.get(item.id)||0)).join('')+'</details>':'');
    content().querySelectorAll('[data-open-ticket]').forEach(b=>b.addEventListener('click',()=>renderThread(b.dataset.openTicket)));
  }
  function ticketCard(item,unreadCount=0){
    const status=String(item.status||'novo');
    const statusLabels={novo:'Aguardando atendimento',respondido:'Respondido',aguardando_master:'Mensagem enviada · aguardando suporte',resolvido:'Resolvido',encerrado_automaticamente:'Encerrado automaticamente'};
    const unreadBadge=unreadCount>0?'<span class="support-unread-badge" aria-label="'+unreadCount+' mensagens não lidas">'+(unreadCount>99?'99+':unreadCount)+'</span>':'';
    return '<article class="support-ticket user-support-ticket"><div class="support-ticket-head"><span class="support-ticket-type">'+escapeHtml(item.category)+'</span><span class="support-ticket-status">'+escapeHtml(statusLabels[status]||'Aguardando atendimento')+'</span>'+unreadBadge+'</div><h3>'+escapeHtml(item.subject)+'</h3><p>'+escapeHtml(item.message)+'</p><small>Enviado em '+new Date(item.created_at).toLocaleString('pt-BR')+'</small><button type="button" class="support-open-thread" data-open-ticket="'+item.id+'">Abrir conversa <span>›</span></button></article>';
  }
  async function renderThread(messageId){
    activeMessageId=messageId;
    const {data:item,error}=await supabase.from('mcf_support_messages').select('*').eq('id',messageId).eq('user_id',user.id).single();
    if(error||!item){content().textContent='Não foi possível abrir este chamado.';return;}
    const {data:replies}=await supabase.from('mcf_support_replies').select('*').eq('message_id',messageId).order('created_at',{ascending:true});
    const isClosed=['resolvido','encerrado_automaticamente','fechado','concluido','encerrado'].includes(String(item.status||'').toLowerCase());
    const statusLabels={novo:'Aguardando atendimento',respondido:'Respondido',aguardando_master:'Aguardando suporte',resolvido:'Resolvido',encerrado_automaticamente:'Encerrado automaticamente'};
    content().innerHTML='<button type="button" class="support-back-link" id="backToTickets">‹ Voltar aos chamados</button><article class="support-ticket"><div class="support-ticket-head"><span class="support-ticket-type">'+escapeHtml(item.category)+'</span><span class="support-ticket-status">'+escapeHtml(statusLabels[item.status]||'Chamado em aberto')+'</span></div><h3>'+escapeHtml(item.subject)+'</h3><div class="support-thread"><div class="support-reply from-user"><strong>Você</strong><p>'+escapeHtml(item.message)+'</p><small>'+new Date(item.created_at).toLocaleString('pt-BR')+'</small></div>'+(replies||[]).map(reply=>'<div class="support-reply '+(reply.is_master?'from-master':'from-user')+'"><strong>'+(reply.is_master?'Suporte · MASTER':'Você')+'</strong><p>'+escapeHtml(reply.message)+'</p><small>'+new Date(reply.created_at).toLocaleString('pt-BR')+'</small></div>').join('')+'</div></article>'+(isClosed?'<div class="support-closed-notice">✓ Este chamado foi finalizado. Para precisar de novo atendimento, crie um novo chamado.</div>':'<form id="supportContinueForm" class="support-reply-form"><label>Continuar conversa<textarea name="reply" rows="3" maxlength="3000" placeholder="Escreva sua mensagem..." required></textarea></label><button class="primary-button submit-button" type="submit">Enviar mensagem ↗</button></form>');
    const lastVisibleReplyAt=(replies||[]).filter(reply=>reply.is_master).reduce((latest,reply)=>!latest||new Date(reply.created_at)>new Date(latest)?reply.created_at:latest,null)||item.created_at;
    const {error:readStateError}=await supabase.from('mcf_support_read_state').upsert({user_id:user.id,message_id:messageId,last_read_at:lastVisibleReplyAt,updated_at:new Date().toISOString()},{onConflict:'user_id,message_id'});
    if(readStateError)console.warn('Não foi possível marcar as respostas como lidas:',readStateError.message);
    content().querySelector('#backToTickets').addEventListener('click',renderTickets);
    if(isClosed)return;
    content().querySelector('#supportContinueForm').addEventListener('submit',async e=>{
      e.preventDefault();const form=e.currentTarget,button=form.querySelector('button'),message=String(new FormData(form).get('reply')||'').trim();if(!message)return;button.disabled=true;
      const {error:replyError}=await supabase.from('mcf_support_replies').insert({message_id:messageId,author_id:user.id,is_master:false,message});
      if(replyError){button.disabled=false;button.textContent='Erro ao enviar. Tente novamente';return;}
      await renderThread(messageId);
    });
  }
  function renderComposer(){
    activeMessageId=null;
    if(!content())return;setTab('new');
    content().innerHTML='<form id="supportForm" class="support-composer"><label>Tipo de mensagem<select name="category" required><option value="problema">Relatar um problema</option><option value="sugestao">Sugestão de melhoria</option><option value="duvida">Dúvida sobre o aplicativo</option><option value="outro">Outro assunto</option></select></label><label>Assunto<input name="subject" maxlength="100" placeholder="Resuma o que aconteceu" required></label><label>Descreva sua mensagem<textarea name="message" rows="5" maxlength="3000" placeholder="Conte os detalhes para nossa equipe..." required></textarea></label><button class="primary-button submit-button" id="sendSupport" type="submit">Enviar mensagem <span>↗</span></button><div id="supportFeedback" class="support-feedback" role="status"></div><div class="support-privacy-note">Seu chamado fica vinculado somente à sua conta.</div></form>';
    content().querySelector('#supportForm').addEventListener('submit',async e=>{
      e.preventDefault();const form=e.currentTarget,button=form.querySelector('#sendSupport'),feedback=form.querySelector('#supportFeedback');button.disabled=true;button.textContent='Enviando...';
      try{
        const fd=new FormData(form);
        const {data:ticket,error}=await supabase.from('mcf_support_messages').insert({user_id:user.id,user_email:user.email||'',user_name:localStorage.getItem('mcf-user-name')||'',category:String(fd.get('category')),subject:String(fd.get('subject')).trim(),message:String(fd.get('message')).trim()}).select().single();
        if(error)throw error;
        form.innerHTML='<div class="support-send-success"><div class="support-envelope-scene"><div class="support-envelope"><span>✉</span></div><i class="support-send-trail"></i></div><h3>Mensagem enviada!</h3><p>Seu chamado chegou à nossa equipe. Você poderá acompanhar a resposta por aqui.</p><button type="button" class="primary-button submit-button" id="viewCreatedTicket">Ver meu chamado</button></div>';
        form.querySelector('#viewCreatedTicket').addEventListener('click',()=>renderThread(ticket.id));
        refreshNotificationBadge();
      }catch(error){feedback.textContent=error.message||'Não foi possível enviar. Tente novamente.';button.disabled=false;button.innerHTML='Enviar mensagem <span>↗</span>';}
    });
  }
  await render();
}
async function showNotificationsPage() {
  const root = document.querySelector('#modalRoot');
  root.innerHTML = `<div class="modal-backdrop" id="notificationsBackdrop"><section class="account-modal notification-page"><button class="modal-close" id="closeNotifications">×</button><span class="modal-kicker">CENTRAL DE AVISOS</span><h2>Notificações</h2><p>Vencimentos, pagamentos e alertas das suas contas.</p><div id="notificationList" class="notification-list"><p class="empty-bills">Carregando avisos...</p></div></section></div>`;
  const close = () => root.innerHTML = '';
  document.querySelector('#closeNotifications').addEventListener('click', close);
  document.querySelector('#notificationsBackdrop').addEventListener('click', e => { if (e.target.id === 'notificationsBackdrop') close(); });
  const list = document.querySelector('#notificationList');
  if (!supabase) { list.innerHTML = '<p class="empty-bills">Conecte sua conta para consultar os avisos.</p>'; return; }
  const { data: { user } } = await supabase.auth.getUser();
  const { data, error } = await supabase.from('mcf_notification_history').select('*').eq('user_id',user?.id||'').order('created_at', { ascending: false }).limit(50);
  if (error) { list.innerHTML = '<p class="empty-bills">Não foi possível carregar as notificações.</p>'; return; }
  if (!data?.length) { list.innerHTML = '<p class="empty-bills">Você ainda não tem notificações.</p>'; return; }
  list.innerHTML = data.map(item => {const isUpdate=String(item.title||'').toLowerCase().includes('nova atualização');return `<article class="notification-item ${item.read_at ? 'is-read' : ''} ${isUpdate?'app-update-notification':''}"><span class="notification-item-icon">${isUpdate?'↻':'◉'}</span><div><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.body)}</p><small>${new Date(item.created_at).toLocaleString('pt-BR')}</small>${isUpdate?'<button type="button" class="app-update-now" data-apply-app-update>Atualizar agora <span>↗</span></button>':''}</div>${item.read_at ? '' : `<button data-read-notification="${item.id}" aria-label="Marcar como lida">✓</button>`}</article>`;}).join('');
  list.querySelectorAll('[data-apply-app-update]').forEach(button=>button.addEventListener('click',()=>applyAppUpdate(button)));
  list.querySelectorAll('[data-read-notification]').forEach(button => button.addEventListener('click', async () => {
    await supabase.from('mcf_notification_history').update({ read_at: new Date().toISOString() }).eq('id', button.dataset.readNotification);
    await refreshNotificationBadge();
    showNotificationsPage();
  }));
}

const app = document.querySelector('#app');
let screen = 'welcome';
let mode = 'login';
let showPassword = false;
let busy = false;
let notice = '';

const savedName = localStorage.getItem('mcf-user-name') || 'Thalles';
const savedEmail = localStorage.getItem('mcf-user-email') || '';

function initials(name) {
  return (name || 'TT').trim().split(/\s+/).slice(0,2).map(p => p[0]).join('').toUpperCase();
}
function welcomeView() {
  app.innerHTML = `
    <main class="welcome-screen">
      <div class="ambient ambient-one"></div><div class="ambient ambient-two"></div>
      <header class="topbar">
        <div class="brand"><span class="brand-mark"><i></i><i></i><i></i></span><span class="brand-name-stack"><span>Meu Controle <b>&</b> Finanças</span><small>UPCODE DIGITAL</small></span></div>
        <button class="help-button" aria-label="Ajuda" id="helpBtn">?</button>
      </header>
      <section class="welcome-content">
        <div class="eyebrow"><span class="pulse-dot"></span> SUA VIDA FINANCEIRA, MAIS SIMPLES</div>
        <h1>Bem-vindo<br><span>de volta.</span></h1>
        <p class="welcome-copy">Tudo o que importa para cuidar do seu dinheiro, em um só lugar.</p>
        <button class="user-card" id="switchUser">
          <span class="avatar">${initials(savedName)}</span>
          <span class="user-details"><strong>${escapeHtml(savedName)}</strong><small>${savedEmail ? escapeHtml(maskEmail(savedEmail)) : 'Seu espaço financeiro'}</small><em>Trocar usuário</em></span>
          <span class="chevron">›</span>
        </button>
      </section>
      <div class="welcome-bottom">
        <div class="feature-line"><span class="feature-icon">✦</span><span>Organização e clareza para suas decisões.</span></div>
        <button class="primary-button enter-button" id="enterBtn">Entrar <span>↗</span></button>
        <p class="secure-note"><span>⌑</span> Acesso seguro e protegido</p>
      </div>
    </main>`;
  document.querySelector('#enterBtn').addEventListener('click', () => { screen='login'; mode='login'; render(); });
  document.querySelector('#switchUser').addEventListener('click', async () => {
    const next = await appPrompt('Qual nome deseja exibir?', savedName, 'Nome do perfil');
    if (next && next.trim()) { localStorage.setItem('mcf-user-name', next.trim()); render(); }
  });
  document.querySelector('#helpBtn').addEventListener('click', () => appAlert('Entre com seu e-mail e senha para acessar sua área financeira.'));
}
function loginView() {
  app.innerHTML = `
    <main class="login-screen">
      <div class="login-glow"></div>
      <header class="login-topbar">
        <button class="back-button" id="backBtn" aria-label="Voltar">←</button>
        <div class="mini-brand"><span class="brand-mark"><i></i><i></i><i></i></span> MCF</div>
        <span class="top-spacer"></span>
      </header>
      <section class="login-panel">
        <div class="login-symbol"><span class="brand-mark large"><i></i><i></i><i></i></span></div>
        <div class="login-heading"><div class="eyebrow">MEU CONTROLE & FINANÇAS</div><div class="login-developer">UPCODE DIGITAL</div><h1>${mode==='login'?'Acesse sua conta':mode==='signup'?'Crie sua conta':'Redefina sua senha'}</h1><p>${mode==='login'?'Que bom ter você por aqui novamente.':mode==='signup'?'Comece a organizar sua vida financeira.':'Informe seu e-mail para receber um link seguro e redefinir sua senha.'}</p></div>
        <form id="authForm" class="auth-form">
          ${mode==='signup'?'<label>Nome completo<input name="name" type="text" autocomplete="name" placeholder="Como podemos te chamar?" required /></label>':''}
          <label>E-mail<input name="email" type="email" autocomplete="email" placeholder="seuemail@exemplo.com" value="${escapeAttr(savedEmail)}" required /></label>
          ${mode!=='reset'?'<label>Senha<div class="password-wrap"><input name="password" type="'+(showPassword?'text':'password')+'" autocomplete="'+(mode==='login'?'current-password':'new-password')+'" placeholder="Digite sua senha" minlength="6" required /><button type="button" id="togglePassword" aria-label="Mostrar senha">'+(showPassword?'◉':'◎')+'</button></div></label>':''}
          ${mode==='login'?'<div class="forgot-row"><button type="button" class="text-button" id="forgotBtn">Esqueceu sua senha?</button></div>':''}
          <button class="primary-button submit-button" type="submit" ${busy?'disabled':''}>${busy?'Aguarde...':mode==='login'?'Entrar':mode==='signup'?'Criar conta':'Enviar link de recuperação'} <span>↗</span></button>
          <div class="notice ${notice?'visible':''}" role="status">${escapeHtml(notice)}</div>
        </form>
        <div class="auth-switch">${mode==='login'?'Ainda não tem uma conta?':'Já possui uma conta?'} <button id="switchMode">${mode==='login'?'Criar conta':'Fazer login'}</button></div>
      </section>
      <footer class="login-footer"><span class="lock-icon">⌑</span> Seus dados protegidos. Sua tranquilidade em primeiro lugar.</footer>
    </main>`;
  document.querySelector('#backBtn').addEventListener('click', () => { screen='welcome'; notice=''; render(); });
  document.querySelector('#togglePassword')?.addEventListener('click', () => { showPassword=!showPassword; render(); });
  document.querySelector('#switchMode').addEventListener('click', () => { mode=mode==='login'?'signup':'login'; notice=''; render(); });
  document.querySelector('#forgotBtn')?.addEventListener('click', () => { mode='reset'; notice='Informe seu e-mail para receber o link de recuperação.'; render(); });
  document.querySelector('#authForm').addEventListener('submit', handleAuth);
}
function escapeHtml(s='') { return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function escapeAttr(s='') { return escapeHtml(s); }
function maskEmail(email) { const [u,d]=email.split('@'); return u ? u.slice(0,2)+'•••@'+(d||'') : ''; }
async function handleAuth(e) {
  e.preventDefault();
  const data = new FormData(e.currentTarget);
  const email = String(data.get('email')||'').trim();
  const password = String(data.get('password')||'');
  if (!supabase) { notice='A conexão de acesso ainda não está configurada. Tente novamente mais tarde.'; render(); return; }
  busy=true; notice=''; render();
  try {
    if (mode==='login') {
      const {error}=await supabase.auth.signInWithPassword({email,password});
      if (error) throw error;
      const {data:{user}}=await supabase.auth.getUser();
      if(user) await initializeUserStorage({user});
      rawLocalStorage.setItem('mcf-user-email', email);
      localStorage.setItem('mcf-user-name', email.split('@')[0]);
      notice='Login realizado com sucesso.';
    } else if (mode==='signup') {
      const name=String(data.get('name')||'').trim();
      const {data:signupData,error}=await supabase.auth.signUp({email,password,options:{data:{full_name:name,mcf_fresh_account:true}}});
      if (error) throw error;
      if(signupData?.session&&signupData?.user) await initializeUserStorage({user:signupData.user});
      rawLocalStorage.setItem('mcf-user-email', email);
      localStorage.setItem('mcf-user-name', name || email.split('@')[0]);
      notice='E-mail enviado! Verifique sua caixa de entrada para confirmar seu cadastro. Se não encontrar, confira também o spam.';
    } else {
      const {error}=await supabase.auth.resetPasswordForEmail(email);
      if (error) throw error;
      rawLocalStorage.setItem('mcf-user-email', email);
      notice='E-mail enviado! Enviamos um link seguro para redefinir sua senha. Confira sua caixa de entrada e também o spam.';
    }
  } catch(err) { notice=err.message || 'Não foi possível concluir. Confira os dados e tente novamente.'; }
  busy=false; render();
}
async function render() {
  if (supabase) {
    const {data:{session}}=await supabase.auth.getSession();
    if (session) { await initializeUserStorage(session); await authenticatedView(session); return; }
  }
  screen==='welcome'?welcomeView():loginView();
}
async function authenticatedView(session) {
  await syncBillsFromCloud(session);
  registerAppServiceWorker().catch(error => console.warn('Service worker indisponível:', error.message));
  const name=session.user.user_metadata?.full_name || localStorage.getItem('mcf-user-name') || session.user.email?.split('@')[0] || savedName;
  const allBills=JSON.parse(localStorage.getItem('mcf-bills')||'[]');
  const bills=allBills.filter(b=>!b.isLoan);
  const localToday=new Date();
  const todayKey=localToday.getFullYear()+'-'+String(localToday.getMonth()+1).padStart(2,'0')+'-'+String(localToday.getDate()).padStart(2,'0');
  const currentMonthKey=todayKey.slice(0,7);
  const monthlyEntries=[];
  const pendingMonthItems=[];
  const overdueItems=[];
  bills.forEach(bill=>{
    ensureSchedule(bill).forEach(inst=>{
      const remaining=Number(inst.amount||0)-Number(inst.paidAmount||0);
      const due=String(inst.dueDate||bill.dueDate||'').slice(0,10);
      if(!due)return;
      const entry={bill,inst,due,remaining:Math.max(0,remaining)};
      if(due.slice(0,7)===currentMonthKey){
        monthlyEntries.push(entry);
        if(remaining>0.009){if(due<todayKey)overdueItems.push(entry);else pendingMonthItems.push(entry);}
      }else if(due<todayKey&&remaining>0.009){overdueItems.push(entry);}
    });
  });
  const pendingMonthIds=new Set(pendingMonthItems.map(item=>String(item.bill.id)));
  const overdueIds=new Set(overdueItems.map(item=>String(item.bill.id)));
  const pendingMonthCount=pendingMonthIds.size;
  const overdueCount=overdueIds.size;
  const firstName=String(name).trim().split(/\s+/)[0]||'';
  const statusNames=items=>items.slice(0,2).map(item=>String(item.bill.name)+' · '+new Date(item.due+'T12:00:00').toLocaleDateString('pt-BR')).join('  |  ');
  let headerStatusType='empty',headerStatusTitle='Vamos organizar seu mês',headerStatusText='Ainda não há contas com vencimento neste mês. Cadastre seus débitos para acompanhar tudo por aqui.',headerStatusIcon='✦';
  if(overdueItems.length){headerStatusType='overdue';headerStatusTitle=overdueItems.length===1?'Você tem uma conta vencida':'Você tem contas vencidas';headerStatusText=overdueItems.length+' pendência(s) precisam de atenção: '+statusNames(overdueItems)+(overdueItems.length>2?' e outras':'')+'.';headerStatusIcon='!';}
  else if(pendingMonthItems.length){headerStatusType='pending';headerStatusTitle=pendingMonthItems.length+' conta(s) aguardando pagamento';headerStatusText='Fique de olho: '+statusNames(pendingMonthItems)+(pendingMonthItems.length>2?' e outras':'')+'.';headerStatusIcon='◷';}
  else if(monthlyEntries.length){headerStatusType='paid';headerStatusTitle='Tudo em dia neste mês!';headerStatusText='Parabéns, '+firstName+'! Todas as contas previstas para este mês já foram pagas.';headerStatusIcon='✓';}
  const moneyVisible=localStorage.getItem('mcf-show-balance')!=='false';
  const balance=bills.reduce((sum,b)=>sum+Number(b.totalAmount||0),0);
  const totalGoal=balance;
  // Calculate each debt independently: an overpayment on one account must never
  // offset an outstanding balance on another account.
  const billPaidAmount=b=>Array.isArray(b.schedule)?b.schedule.reduce((v,s)=>v+Number(s.paidAmount||0),0):0;
  const billRemainingAmount=b=>Math.max(0,Number(b.totalAmount||0)-billPaidAmount(b));
  const remainingTotal=bills.reduce((sum,b)=>sum+billRemainingAmount(b),0);
  const paidTotal=bills.reduce((sum,b)=>sum+Math.min(Number(b.totalAmount||0),billPaidAmount(b)),0);
  const progress=Math.max(0,Math.min(100,totalGoal>0?(paidTotal/totalGoal)*100:0));
  const gaugeOffset=314.16*(1-progress/100);
  const needleAngle=-90+(180*progress/100);
  app.innerHTML=`
    <main class="dashboard">
      <header class="dash-hero">
        <div class="dash-topline">
          <button class="profile-chip" id="profileBtn"><span class="avatar small-avatar" id="profileAvatar">${localStorage.getItem("mcf-profile-photo")?`<img src="${localStorage.getItem("mcf-profile-photo")}" alt="Foto do perfil">`:initials(name)}</span><span class="level-pill">◆ Nível 1</span></button>
          <div class="header-actions">
            <button aria-label="Pesquisar" class="icon-action" id="searchBtn"><svg viewBox="0 0 24 24"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/></svg></button>
            <button aria-label="Notificações" class="icon-action notification-icon" id="notificationsBtn"><svg viewBox="0 0 24 24"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg><i id="notificationDot" hidden></i><span class="notification-count" id="notificationCount" hidden></span></button>
            <button aria-label="Mensagens" class="icon-action" id="messagesBtn"><svg viewBox="0 0 24 24"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v10a2.5 2.5 0 0 1-2.5 2.5H9l-5 3z"/></svg></button>
          </div>
        </div>
        <section class="welcome-dashboard-card status-${headerStatusType}">
          <div class="welcome-card-heading"><div class="welcome-card-copy"><span class="welcome-card-kicker">PAINEL FINANCEIRO <i></i> VISÃO DO MÊS</span><h1>Bem-vindo, <strong>${escapeHtml(name)}</strong></h1><p>Seu dinheiro mais organizado, suas decisões mais tranquilas.</p></div><span class="welcome-card-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 17.5 9 12l3.5 3.5L20 7"/><path d="M14.5 7H20v5.5"/></svg></span></div>
          <div class="monthly-status-card"><span class="monthly-status-icon" aria-hidden="true">${headerStatusIcon}</span><div class="monthly-status-copy"><span class="monthly-status-label">STATUS DAS CONTAS · ${escapeHtml(localToday.toLocaleDateString("pt-BR",{month:"long"}).toUpperCase())}</span><strong>${escapeHtml(headerStatusTitle)}</strong><p>${escapeHtml(headerStatusText)}</p></div><span class="monthly-status-pulse" aria-hidden="true"></span></div>
        </section>
      </header>
      <section class="dash-sheet">
        <div class="sheet-handle"></div>
        <div class="sheet-title-row"><h2>Contas a pagar</h2><button class="eye-button" id="toggleBalance" aria-label="${moneyVisible?'Ocultar valores':'Mostrar valores'}" title="${moneyVisible?'Ocultar valores':'Mostrar valores'}"><svg viewBox="0 0 24 24" aria-hidden="true">${moneyVisible?'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>':'<path d="m3 3 18 18"/><path d="M10.6 5.1A11.8 11.8 0 0 1 12 5c6.5 0 10 7 10 7a16 16 0 0 1-3.1 3.8"/><path d="M6.2 6.2C3.5 8 2 12 2 12s3.5 7 10 7c1.2 0 2.3-.2 3.3-.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>'}</svg></button></div>
        <div class="quick-actions">
          <button class="quick-action add-account" id="addAccountBtn"><span class="quick-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20z"/><path d="M14 3.5V8h4M9 12h6M9 15.5h3"/><circle cx="18.5" cy="18.5" r="4"/><path d="M18.5 16.5v4M16.5 18.5h4"/></svg></span><span>Registrar<br>débito</span></button>
          <button class="quick-action future-action" id="futureOne"><span class="quick-icon"><svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h10"/></svg></span><span>Divisão de renda<br><small>Planejamento financeiro</small></span></button>
          <button class="quick-action future-action" id="futureTwo"><span class="quick-icon"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 8h10M7 12h4M7 16h7"/></svg></span><span>Dívidas do mês<br><small>Todos os gastos e contas</small></span></button>
          <button class="quick-action future-action shopping-action" id="futureThree"><span class="quick-icon"><svg viewBox="0 0 24 24"><path d="M3 4h2l2.2 10.2a2 2 0 0 0 2 1.6h8.9a2 2 0 0 0 1.9-1.4L22 8H6"/><circle cx="10" cy="20" r="1.4"/><circle cx="18" cy="20" r="1.4"/></svg></span><span>Carrinho de compras<br><small>Mercado • Açougue • Hortifruti</small></span></button>
        </div>
        <section class="progress-gauge-card">
          <div class="gauge-heading"><div><span class="muted-label">OBJETIVO DE PAGAMENTO</span><h3>Meu progresso</h3></div><span class="gauge-percent">${progress.toFixed(0)}%</span></div>
          <div class="fuel-gauge">
            <svg viewBox="0 0 300 190" role="img" aria-label="Progresso de pagamentos: ${progress.toFixed(0)} por cento">
              <defs><linearGradient id="gaugeGradient" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#f7a04b"/><stop offset="100%" stop-color="#ed5b20"/></linearGradient></defs>
              <path class="gauge-track" d="M40 140 A110 110 0 0 1 260 140"/>
              <path class="gauge-progress" d="M40 140 A110 110 0 0 1 260 140" style="stroke-dasharray:345.58;stroke-dashoffset:${345.58*(1-progress/100)}"/>
              <g class="gauge-needle" style="transform:rotate(${needleAngle}deg)"><path d="M150 140 L150 48"/></g>
              <circle class="gauge-hub-outer" cx="150" cy="140" r="12"/><circle class="gauge-hub" cx="150" cy="140" r="6"/>
              <text x="35" y="164" class="gauge-end-label">0%</text><text x="265" y="164" text-anchor="end" class="gauge-end-label">100%</text>
            </svg>
            <div class="gauge-center-label"><strong>${moneyVisible?formatMoney(paidTotal):'••••••'}</strong><span>VALOR JÁ PAGO</span></div>
          </div>
          <div class="gauge-values"><div><small>Valor total</small><strong>${moneyVisible?formatMoney(totalGoal):'••••••'}</strong></div><div><small>Falta pagar</small><strong>${moneyVisible?formatMoney(remainingTotal):'••••••'}</strong></div></div>
        </section>
        <div class="accounts-summary">
          <div class="summary-top"><div><span class="muted-label">Total de contas a pagar</span><strong class="total-balance">${moneyVisible?formatMoney(balance):'••••••'}</strong></div><span class="account-count">${bills.length} ${bills.length===1?'débito':'débitos'}</span></div>
          ${bills.length?bills.slice().sort((a,b)=>String(a.dueDate).localeCompare(String(b.dueDate))).map(b=>`<div class="account-row account-row-clickable" data-open-bill="${escapeAttr(b.id)}" role="button" tabindex="0" aria-label="Abrir detalhes de ${escapeAttr(b.name)}">${financeTypeIcon(b,"bank-symbol")}<span class="account-info"><strong>${escapeHtml(b.name)}</strong><small>Vence em ${escapeHtml(new Date(b.dueDate+'T12:00:00').toLocaleDateString('pt-BR'))} · ${b.isFixed?'Conta fixa':b.isInstallment?(`${Number(b.installments)||1} parcelas`):'Conta comum'}</small></span><div class="account-value-wrap"><strong class="account-value">${moneyVisible?formatMoney(Number(b.totalAmount||0)):'••••'}</strong><small class="account-remaining">Restante: ${moneyVisible?formatMoney(billRemainingAmount(b)):'••••'}</small></div><span class="account-open-chevron">›</span></div>`).join(''):'<div class="empty-accounts"><span class="empty-icon">＋</span><strong>Nenhuma conta a pagar cadastrada</strong><p>Registre seu primeiro débito para acompanhar vencimentos e parcelas.</p><button id="emptyAddBtn">Registrar primeiro débito</button></div>'}</div>
        <div class="bottom-space"></div>
      </section>
      <nav class="bottom-nav" aria-label="Navegação principal">
        <button class="nav-item active" id="navHome" aria-label="Início"><span class="nav-icon-wrap"><svg viewBox="0 0 24 24"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg></span><span class="nav-label">Início</span></button>
        <button class="nav-item nav-debts" id="navAccounts" aria-label="Débitos pendentes"><span class="nav-icon-wrap"><svg viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7 9h10M7 13h6M7 16.5h3"/></svg>${pendingMonthCount?`<i class="nav-count nav-count-month" aria-label="${pendingMonthCount} débitos pendentes neste mês">${pendingMonthCount>99?'99+':pendingMonthCount}</i>`:''}${overdueCount?`<i class="nav-count nav-count-overdue" aria-label="${overdueCount} débitos vencidos">${overdueCount>99?'99+':overdueCount}</i>`:''}</span><span class="nav-label">Débitos</span></button>
        <button class="nav-item" id="navLoans" aria-label="Empréstimos"><span class="nav-icon-wrap"><svg viewBox="0 0 24 24"><path d="M3 17.5c2.2-2.2 4.3-3.3 6.5-3.3h2.2a2 2 0 0 1 0 4H9.5"/><path d="m12 16 2.2-1.8a3 3 0 0 1 3.7 0l2.6 2.1-4.8 4H8.5L4 17.5"/><circle cx="16" cy="7" r="4"/><path d="M16 5v4M14.5 6.5h3"/></svg></span><span class="nav-label">Empréstimos</span></button>
        <button class="nav-item" id="navPayments" aria-label="Movimentações"><span class="nav-icon-wrap"><svg viewBox="0 0 24 24"><path d="M7 7h13l-3.5-3.5M20 7l-3.5 3.5"/><path d="M17 17H4l3.5 3.5M4 17l3.5-3.5"/></svg></span><span class="nav-label">Meus investimentos</span></button>
        <button class="nav-item" id="navMenu" aria-label="Menu"><span class="nav-icon-wrap"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg></span><span class="nav-label">Menu</span></button>
      </nav>
      <div id="modalRoot"></div>
    </main>`;
  document.querySelector('#toggleBalance').addEventListener('click',()=>{localStorage.setItem('mcf-show-balance',String(!moneyVisible));authenticatedView(session);});
  document.querySelectorAll('[data-open-bill]').forEach(row=>{
    const open=()=>showBillDetails(row.dataset.openBill);
    row.addEventListener('click',open);
    row.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();open();}});
  });
  document.querySelector('#addAccountBtn').addEventListener('click',showRegistrationChoice);
  document.querySelector('#emptyAddBtn')?.addEventListener('click',showRegistrationChoice);
  document.querySelector('#profileBtn').addEventListener('click',showProfileModal);
  document.querySelector('#searchBtn').addEventListener('click',showSearchPage);
  document.querySelector('#notificationsBtn').addEventListener('click',showNotificationsPage);
  document.querySelector('#messagesBtn').addEventListener('click',showSupportPage);
  refreshNotificationBadge(session);
  startUserNotificationRealtime(session.user.id);
  startMasterSupportRealtime();
  publishAppUpdateNotice(session);
  document.getElementById('futureOne')?.addEventListener('click',showInvestmentPage);
  document.getElementById('futureTwo')?.addEventListener('click',showMonthlyBillsSummary);
  document.getElementById('futureThree')?.addEventListener('click',showShoppingCartPage);
  document.getElementById('navPayments')?.addEventListener('click',showInvestmentsPortfolio);
  document.querySelector('#navAccounts').addEventListener('click',showPendingBillsPage);
  document.querySelector('#navLoans').addEventListener('click',showLoansPage);
  document.querySelector('#navMenu').addEventListener('click',showMenuModal);
  document.querySelector('#navHome').addEventListener('click',()=>authenticatedView(session));
}




async function showShoppingCartPage(){
  const entitlement=await getCurrentEntitlement();
  if(!entitlement.master_override&&!['advanced','lifetime'].includes(entitlement.plan)){showPlanOptions();return;}
  const root=document.querySelector('#modalRoot');
  const catalog={
    market:['Absorvente','Água sanitária','Álcool 70%','Amaciante','Arroz','Aveia','Azeite','Azeitona','Biscoito','Café','Canela','Cereal matinal','Chá','Chocolate','Condicionador','Creme de leite','Creme dental','Desinfetante','Detergente','Ervilha','Farinha de mandioca','Farinha de trigo','Feijão','Fermento','Fio dental','Fósforo','Gelatina','Guardanapo','Leite','Leite condensado','Macarrão','Maionese','Margarina','Milho','Molho de tomate','Mostarda','Óleo','Papel higiênico','Papel toalha','Sabão em barra','Sabão em pó','Sabonete','Sal','Shampoo','Suco','Tempero pronto','Vinagre'],
    butcher:['Acém','Alcatra','Bisteca bovina','Bisteca suína','Carne moída','Contra-filé','Costela bovina','Coxa de frango','Coxa e sobrecoxa','Cupim','Fígado bovino','Filé de frango','Frango inteiro','Lagarto','Linguiça calabresa','Linguiça toscana','Maminha','Músculo','Paleta bovina','Patinho','Peito bovino','Peito de frango','Pernil suíno','Picanha'],
    produce:['Abacate','Abacaxi','Abóbora','Abobrinha','Acelga','Agrião','Alface','Alho','Banana','Batata','Batata-doce','Berinjela','Beterraba','Brócolis','Cebola','Cenoura','Chuchu','Coentro','Couve','Couve-flor','Espinafre','Laranja','Limão','Maçã','Mamão','Manga','Maracujá','Melancia','Melão','Morango','Pepino','Pimentão','Quiabo','Repolho','Rúcula','Tomate','Uva']
  };
  const labels={market:'Mercado',butcher:'Açougue',produce:'Hortifruti'};
  const icons={market:'🛒',butcher:'🥩',produce:'🥬'};
  const defaultUnit={market:'un',butcher:'kg',produce:'kg'};
  const units=['un','kg','g','L','ml','pacote','caixa','dúzia','maço'];
  const storageKey='mcf-shopping-cart';
  let cartStorageKey=storageKey,historyStorageKey='mcf-shopping-price-history';
  const load=(key)=>{try{return JSON.parse(localStorage.getItem(key)||'[]')}catch(_){return []}};
  let items=load(storageKey);
  let priceHistory=load('mcf-shopping-price-history');
  let active='market',query='',editorBusy=false;
  const money=v=>formatMoney(Number(v)||0);
  const parsePrice=value=>{
    let s=String(value||'').trim().replace(/[R$\s]/g,'');
    if(s.includes(','))s=s.replace(/\./g,'').replace(',','.');
    const n=Number(s);return Number.isFinite(n)&&n>=0?n:0;
  };
  const productKey=(name,category,unit)=>category+'|'+String(name).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('pt-BR').trim()+'|'+unit;
  const historyFor=(name,category,unit)=>{
    const key=productKey(name,category,unit);
    return priceHistory.find(p=>p.product_key===key)||null;
  };
  const saveLocal=()=>{
    localStorage.setItem(cartStorageKey,JSON.stringify(items));
    localStorage.setItem(historyStorageKey,JSON.stringify(priceHistory));
  };
  const syncItem=async item=>{
    if(!supabase)return;
    try{
      const {data:{user}}=await supabase.auth.getUser();
      if(!user)return;
      const {error}=await supabase.from('mcf_shopping_items').upsert({user_id:user.id,item_id:String(item.id),item_data:item,updated_at:new Date().toISOString()},{onConflict:'user_id,item_id'});
      if(error)throw error;
    }catch(error){console.warn('Falha ao sincronizar item da lista:',error.message);}
  };
  const removeCloudItem=async id=>{
    if(!supabase)return;
    try{
      const {data:{user}}=await supabase.auth.getUser();
      if(user){const {error}=await supabase.from('mcf_shopping_items').delete().eq('user_id',user.id).eq('item_id',String(id));if(error)throw error;}
    }catch(error){console.warn('Falha ao remover item da nuvem:',error.message);}
  };
  const savePriceHistory=async item=>{
    const price=Number(item.price)||0;
    if(price<=0)return;
    const key=productKey(item.name,item.category,item.unit||defaultUnit[item.category]||'un');
    const row={product_key:key,product_name:item.name,category:item.category,unit:item.unit||'un',last_price:price,last_purchased_at:new Date().toISOString(),updated_at:new Date().toISOString()};
    const existing=priceHistory.findIndex(p=>p.product_key===key);
    if(existing>=0)priceHistory[existing]=row;else priceHistory.unshift(row);
    localStorage.setItem(historyStorageKey,JSON.stringify(priceHistory));
    if(!supabase)return;
    try{
      const {data:{user}}=await supabase.auth.getUser();
      if(!user)return;
      const {error}=await supabase.from('mcf_shopping_price_history').upsert({user_id:user.id,...row},{onConflict:'user_id,product_key'});
      if(error)throw error;
    }catch(error){console.warn('Falha ao salvar histórico de preços:',error.message);}
  };
  if(supabase){
    try{
      const {data:{user}}=await supabase.auth.getUser();
      if(user){
        cartStorageKey=storageKey+'-'+user.id;
        historyStorageKey='mcf-shopping-price-history-'+user.id;
        if(localStorage.getItem(cartStorageKey)===null){const legacy=load(storageKey);if(legacy.length)items=legacy;localStorage.removeItem(storageKey);}
        else items=load(cartStorageKey);
        if(localStorage.getItem(historyStorageKey)===null){const legacyPrices=load('mcf-shopping-price-history');if(legacyPrices.length)priceHistory=legacyPrices;localStorage.removeItem('mcf-shopping-price-history');}
        else priceHistory=load(historyStorageKey);
        saveLocal();
        const [cloudItems,cloudPrices]=await Promise.all([
          supabase.from('mcf_shopping_items').select('item_id,item_data,updated_at').eq('user_id',user.id),
          supabase.from('mcf_shopping_price_history').select('product_key,product_name,category,unit,last_price,last_purchased_at,updated_at').eq('user_id',user.id)
        ]);
        if(!cloudItems.error){
          const merged=new Map((cloudItems.data||[]).map(row=>[String(row.item_id),row.item_data]));
          items.forEach(item=>{const cloud=merged.get(String(item.id));if(!cloud||new Date(item.updatedAt||0)>new Date(cloud.updatedAt||0))merged.set(String(item.id),item);});
          items=[...merged.values()].filter(Boolean);
          saveLocal();
          if(items.length)await supabase.from('mcf_shopping_items').upsert(items.map(item=>({user_id:user.id,item_id:String(item.id),item_data:item,updated_at:new Date().toISOString()})),{onConflict:'user_id,item_id'});
        }
        if(!cloudPrices.error){
          const merged=new Map((cloudPrices.data||[]).map(row=>[row.product_key,row]));
          priceHistory.forEach(row=>{const cloud=merged.get(row.product_key);if(!cloud||new Date(row.updated_at||0)>new Date(cloud.updated_at||0))merged.set(row.product_key,row);});
          priceHistory=[...merged.values()];
          localStorage.setItem(historyStorageKey,JSON.stringify(priceHistory));
          const rows=priceHistory.map(row=>({user_id:user.id,...row}));
          if(rows.length)await supabase.from('mcf_shopping_price_history').upsert(rows,{onConflict:'user_id,product_key'});
        }
      }
    }catch(error){console.warn('Não foi possível carregar a lista da nuvem:',error.message);}
  }
  const close=()=>root.innerHTML='';
  const render=()=>{
    // Mantém a posição de leitura quando a lista é redesenhada (ex.: marcar comprado).
    const previousScrollTop=root.querySelector('.shopping-page')?.scrollTop||0;
    const filtered=catalog[active].filter(n=>n.toLocaleLowerCase('pt-BR').includes(query.toLocaleLowerCase('pt-BR'))).sort((a,b)=>a.localeCompare(b,'pt-BR'));
    const cartTotal=items.reduce((s,x)=>s+Number(x.qty||0)*Number(x.price||0),0);
    const done=items.filter(x=>x.done).length;
    const categories=Object.keys(catalog).map(k=>'<button type="button" class="shopping-category '+(active===k?'active':'')+'" data-shopping-category="'+k+'"><span>'+icons[k]+'</span><strong>'+labels[k]+'</strong><small>'+items.filter(x=>x.category===k).length+' itens</small></button>').join('');
    const products=filtered.map(n=>{
      const prior=historyFor(n,active,defaultUnit[active]);
      return '<button type="button" class="shopping-product" data-add-product="'+escapeAttr(n)+'"><span><strong>'+escapeHtml(n)+'</strong>'+(prior?'<small>Último preço: '+money(prior.last_price)+' / '+escapeHtml(prior.unit)+'</small>':'<small>Toque para adicionar quantidade e preço</small>')+'</span><i>＋</i></button>';
    }).join('')||'<p class="shopping-empty">Nenhum produto encontrado. Você pode cadastrar um produto personalizado abaixo.</p>';
    const cart=items.map((x,i)=>{
      const subtotal=Number(x.qty||0)*Number(x.price||0);
      return '<article class="shopping-cart-row '+(x.done?'is-done':'')+'"><button type="button" class="shopping-check" data-toggle-shopping="'+i+'" aria-label="Marcar como comprado">'+(x.done?'✓':'')+'</button><div class="shopping-cart-copy"><strong>'+escapeHtml(x.name)+'</strong><small>'+labels[x.category]+' · '+Number(x.qty||0)+' '+escapeHtml(x.unit||'un')+(Number(x.price)>0?' · '+money(x.price)+' cada':' · preço não informado')+'</small><b>'+(Number(x.price)>0?money(subtotal):'Adicionar preço')+'</b></div><div class="shopping-row-actions"><button type="button" data-edit-shopping="'+i+'" aria-label="Editar produto"><svg viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg></button><button type="button" data-remove-shopping="'+i+'" aria-label="Excluir produto">×</button></div></article>';
    }).join('')||'<p class="shopping-empty">Sua lista está vazia. Escolha um produto para começar.</p>';
    root.innerHTML='<div class="modal-backdrop page-backdrop" id="shoppingBackdrop"><section class="account-modal shopping-page shopping-page-upgraded"><button class="modal-close" id="closeShopping" aria-label="Fechar">×</button><span class="modal-kicker">LISTA INTELIGENTE DE COMPRAS</span><h2>Meu carrinho</h2><p>Adicione produtos, informe quantidade e preço e acompanhe seu orçamento.</p><div class="shopping-summary"><div><small>PRODUTOS</small><strong>'+items.length+'</strong></div><div><small>COMPRADOS</small><strong>'+done+'</strong></div><div><small>TOTAL ESTIMADO</small><strong>'+money(cartTotal)+'</strong></div></div><div class="shopping-category-grid">'+categories+'</div><div class="shopping-section-heading"><div><span class="shopping-section-kicker">'+icons[active]+' '+labels[active].toUpperCase()+'</span><h3>Escolha os produtos</h3></div><span class="shopping-alpha">A–Z</span></div><label class="shopping-search"><span>⌕</span><input id="shoppingSearch" type="search" placeholder="Buscar produto..." value="'+escapeAttr(query)+'"></label><div class="shopping-product-list">'+products+'</div><button type="button" class="shopping-custom-trigger" id="shoppingCustomTrigger"><span>＋</span><span><strong>Adicionar produto personalizado</strong><small>Cadastre um item que não está no catálogo</small></span></button><div class="shopping-cart-heading"><div><h3>Minha lista</h3><small>'+items.length+' produto(s) · '+done+' concluído(s)</small></div><button type="button" id="clearShoppingDone" '+(done?'':'disabled')+'>Limpar comprados</button></div><div class="shopping-cart-list">'+cart+'</div><div class="shopping-footer"><span>Total estimado</span><strong>'+money(cartTotal)+'</strong></div><p class="shopping-footnote">Sua lista é sincronizada com sua conta. Os últimos preços ficam guardados como referência para as próximas compras.</p></section></div>';
    const shoppingPage=root.querySelector('.shopping-page');
    if(shoppingPage){
      shoppingPage.scrollTop=previousScrollTop;
      requestAnimationFrame(()=>{const currentPage=root.querySelector('.shopping-page');if(currentPage)currentPage.scrollTop=previousScrollTop;});
    }
    root.querySelector('#closeShopping').addEventListener('click',close);
    root.querySelector('#shoppingBackdrop').addEventListener('click',e=>{if(e.target.id==='shoppingBackdrop')close();});
    root.querySelectorAll('[data-shopping-category]').forEach(b=>b.addEventListener('click',()=>{active=b.dataset.shoppingCategory;query='';render();}));
    const search=root.querySelector('#shoppingSearch');
    search.addEventListener('input',()=>{const pos=search.selectionStart;query=search.value;render();const next=root.querySelector('#shoppingSearch');next.focus();next.setSelectionRange(pos,pos);});
    root.querySelectorAll('[data-add-product]').forEach(b=>b.addEventListener('click',()=>{
      const name=b.dataset.addProduct;
      const unit=defaultUnit[active];
      let item=items.find(x=>x.category===active&&x.name.toLocaleLowerCase('pt-BR')===name.toLocaleLowerCase('pt-BR')&&!x.done);
      if(item){
        item.qty=Number(item.qty||0)+1;
        item.updatedAt=new Date().toISOString();
      }else{
        const saved=historyFor(name,active,unit);
        item={id:globalThis.crypto?.randomUUID?.()||String(Date.now())+'-'+Math.random().toString(36).slice(2),category:active,name,qty:1,unit,price:Number(saved?.last_price)||0,done:false,updatedAt:new Date().toISOString()};
        items.push(item);
      }
      saveLocal();
      syncItem(item);
      render();
      const list=root.querySelector('.shopping-cart-list');
      if(list)list.scrollIntoView({behavior:'smooth',block:'nearest'});
    }));
    root.querySelector('#shoppingCustomTrigger').addEventListener('click',()=>openProductEditor({name:'',category:active,unit:defaultUnit[active],custom:true}));
    root.querySelectorAll('[data-toggle-shopping]').forEach(b=>b.addEventListener('click',async()=>{const x=items[Number(b.dataset.toggleShopping)];if(x){x.done=!x.done;x.updatedAt=new Date().toISOString();saveLocal();await syncItem(x);render();}}));
    root.querySelectorAll('[data-edit-shopping]').forEach(b=>b.addEventListener('click',()=>{const x=items[Number(b.dataset.editShopping)];if(x)openProductEditor({...x,editing:true});}));
    root.querySelectorAll('[data-remove-shopping]').forEach(b=>b.addEventListener('click',async()=>{const x=items[Number(b.dataset.removeShopping)];if(x){items=items.filter(y=>y!==x);saveLocal();await removeCloudItem(x.id);render();}}));
    root.querySelector('#clearShoppingDone').addEventListener('click',async()=>{const removed=items.filter(x=>x.done);items=items.filter(x=>!x.done);saveLocal();await Promise.all(removed.map(x=>removeCloudItem(x.id)));render();});
  };
  const openProductEditor=({name,category,unit,qty,price,done,id,editing,custom})=>{
    const existing=id?items.find(x=>String(x.id)===String(id)):items.find(x=>x.category===category&&x.name.toLocaleLowerCase('pt-BR')===String(name||'').toLocaleLowerCase('pt-BR')&&!x.done);
    const saved=historyFor(name||'',category,unit||defaultUnit[category]);
    const initialQty=qty??existing?.qty??1;
    const initialPrice=price??existing?.price??saved?.last_price??'';
    const unitOptions=units.map(u=>'<option value="'+u+'" '+(u===(unit||existing?.unit||defaultUnit[category])?'selected':'')+'>'+u+'</option>').join('');
    const overlay=document.createElement('div');
    overlay.className='shopping-editor-backdrop';
    overlay.innerHTML='<form class="shopping-editor-card" id="shoppingProductForm"><button type="button" class="shopping-editor-close" aria-label="Fechar">×</button><span class="shopping-editor-kicker">'+(editing?'ATUALIZAR PRODUTO':'NOVO ITEM NA LISTA')+'</span><h3>'+(editing?'Editar produto':'Adicionar produto')+'</h3><p>Informe os detalhes da compra. O preço ficará salvo como referência na sua conta.</p><label>Produto<input name="name" maxlength="70" value="'+escapeAttr(name||'')+'" '+(custom||editing?'':'readonly')+' required placeholder="Nome do produto"></label><div class="shopping-editor-grid"><label>Quantidade<input name="qty" type="number" min="0.01" step="0.01" inputmode="decimal" value="'+Number(initialQty||1)+'" required></label><label>Unidade<select name="unit">'+unitOptions+'</select></label></div><label>Preço por unidade (R$)<div class="shopping-price-input"><span>R$</span><input name="price" type="text" inputmode="decimal" autocomplete="off" value="'+(initialPrice!==''?String(initialPrice).replace('.',','):'')+'" placeholder="0,00"></div></label>'+(saved?'<div class="shopping-last-price"><span>◷</span><span><small>SEU ÚLTIMO PREÇO SALVO</small><strong>'+money(saved.last_price)+' / '+escapeHtml(saved.unit)+'</strong></span></div>':'<div class="shopping-last-price no-history"><span>✦</span><span><small>BASE DE PREÇO</small><strong>O preço informado será guardado para a próxima compra.</strong></span></div>')+'<button class="primary-button shopping-editor-submit" type="submit">'+(editing?'Salvar alterações':'Adicionar à minha lista')+' <span>↗</span></button></form>';
    document.body.appendChild(overlay);
    const closeEditor=()=>overlay.remove();
    overlay.querySelector('.shopping-editor-close').addEventListener('click',closeEditor);
    overlay.addEventListener('click',e=>{if(e.target===overlay)closeEditor();});
    overlay.querySelector('#shoppingProductForm').addEventListener('submit',async e=>{
      e.preventDefault();if(editorBusy)return;
      const fd=new FormData(e.currentTarget);
      const finalName=String(fd.get('name')||'').trim();
      const finalUnit=String(fd.get('unit')||defaultUnit[category]);
      const finalQty=Number(fd.get('qty'));
      const finalPrice=parsePrice(fd.get('price'));
      if(!finalName||!(finalQty>0)){appAlert('Informe o nome e uma quantidade válida.');return;}
      editorBusy=true;
      const button=overlay.querySelector('.shopping-editor-submit');button.disabled=true;button.textContent='Salvando...';
      let item=existing;
      if(item){item.name=finalName;item.category=category;item.qty=finalQty;item.unit=finalUnit;item.price=finalPrice;item.updatedAt=new Date().toISOString();}
      else{item={id:crypto.randomUUID(),category,name:finalName,qty:finalQty,unit:finalUnit,price:finalPrice,done:false,updatedAt:new Date().toISOString()};items.push(item);}
      saveLocal();
      await syncItem(item);
      await savePriceHistory(item);
      editorBusy=false;closeEditor();render();
    });
  };
  render();
}

function showInvestmentsPortfolio(){
  const root=document.querySelector('#modalRoot');
  const load=()=>{try{return JSON.parse(localStorage.getItem('mcf-investments')||'[]')}catch(_){return []}};
  const save=items=>localStorage.setItem('mcf-investments',JSON.stringify(items));
  const items=load();
  const total=items.reduce((s,x)=>s+Number(x.accumulated||0),0);
  const monthly=items.reduce((s,x)=>s+Number(x.monthlyAmount||0),0);
  const totalObjective=items.reduce((s,x)=>s+Number(x.goalAmount||0),0);
  const planningIncome=Number(String(localStorage.getItem('mcf-monthly-income')||'').replace(',','.'))||0;
  const money=v=>formatMoney(Number(v)||0);
  const planningGroups=[
    {id:'needs',percent:50,title:'Necessidades',subtitle:'Essenciais para viver',color:'#48a832',soft:'#edf8e9',goal:'Cobrir suas despesas essenciais e manter sua rotina funcionando.',tip:'Revise seus gastos fixos e elimine o que não for essencial.',items:['Moradia (aluguel ou financiamento)','Contas (água, luz, internet e gás)','Alimentação','Transporte','Saúde','Seguros','Cuidados pessoais']},
    {id:'wants',percent:30,title:'Desejos',subtitle:'O que traz prazer e qualidade de vida',color:'#e5aa16',soft:'#fff7df',goal:'Aproveitar a vida sem sair do controle financeiro.',tip:'Gaste com o que realmente te faz feliz, mas com consciência!',items:['Lazer e hobbies','Restaurantes e delivery','Viagens','Assinaturas (streaming, música e apps)','Compras pessoais','Presentes']},
    {id:'future',percent:20,title:'Poupança e investimentos',subtitle:'O que garante seu futuro',color:'#2879bd',soft:'#eaf4fc',goal:'Construir segurança financeira e realizar seus sonhos.',tip:'Pague-se primeiro! Priorize seu futuro todos os meses.',items:['Poupança de emergência','Investimentos','Aposentadoria','Quitar dívidas','Metas de longo prazo (casa, carro e estudos)']}
  ];
  const planningMarkup=()=>planningGroups.map(group=>`<article class="budget-rule-card" style="--rule-color:${group.color};--rule-soft:${group.soft}">
    <div class="budget-rule-head"><div class="budget-rule-percent">${group.percent}<small>%</small></div><div class="budget-rule-heading"><strong>${group.title}</strong><span>${group.subtitle}</span></div><div class="budget-rule-value">${money(planningIncome*group.percent/100)}<small>por mês</small></div></div>
    <div class="budget-rule-body"><strong class="budget-includes-label">INCLUI</strong><ul>${group.items.map(item=>`<li>${escapeHtml(item)}</li>`).join('')}</ul>
    <div class="budget-rule-objective"><span>◎</span><div><strong>OBJETIVO</strong><p>${group.goal}</p></div></div>
    <div class="budget-rule-tip"><span>✧</span><div><strong>DICA</strong><p>${group.tip}</p></div></div></div>
  </article>`).join('');
  const cards=items.map(item=>{
    const progress=Number(item.goalAmount)>0?Math.min(100,Number(item.accumulated||0)/Number(item.goalAmount)*100):0;
    return `<article class="portfolio-investment-card">
      <div class="portfolio-card-top"><div><span class="portfolio-investment-name">${escapeHtml(item.name)}</span><small>${escapeHtml(item.bank||'Banco não informado')}</small></div><span class="portfolio-investment-chip">Ativo</span></div>
      <div class="portfolio-accumulated"><small>VALOR ACUMULADO</small><strong>${money(item.accumulated)}</strong></div>
      <div class="portfolio-investment-details"><div><small>Aporte mensal</small><strong>${money(item.monthlyAmount)}</strong></div><div><small>Dia do aporte</small><strong>Todo dia ${String(item.dueDay||1).padStart(2,'0')}</strong></div></div>
      <div class="portfolio-goal"><div class="portfolio-goal-heading"><span>Objetivo: ${escapeHtml(item.goal||'Não informado')}</span><b>${Number(item.goalAmount)>0?progress.toFixed(0)+'%':'—'}</b></div>${Number(item.goalAmount)>0?`<div class="portfolio-goal-track"><i style="width:${progress}%"></i></div><small>${money(item.accumulated)} de ${money(item.goalAmount)}</small>`:''}</div>
      <div class="portfolio-card-actions"><button class="portfolio-action-contribute" type="button" data-contribute="${escapeAttr(item.id)}"><span class="portfolio-action-icon contribute-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></span><span class="portfolio-action-copy"><strong>Registrar aporte</strong><small>Adicionar valor investido</small></span></button><button class="portfolio-history-btn" type="button" data-history="${escapeAttr(item.id)}"><span class="portfolio-action-icon history-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 2.64-6.36L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg></span><span class="portfolio-action-copy"><strong>Histórico</strong><small>Ver aportes realizados</small></span><span class="portfolio-action-arrow" aria-hidden="true"></span></button></div>
    </article>`;
  }).join('');
  root.innerHTML=`<div class="modal-backdrop page-backdrop" id="portfolioBackdrop"><section class="account-modal investments-portfolio-page">
    <button class="modal-close" id="closePortfolio">×</button><span class="modal-kicker">PATRIMÔNIO E APORTES</span><h2>Meus investimentos</h2><p>Acompanhe quanto você investe por mês, onde está aplicado e quanto já acumulou para cada objetivo.</p>
    <div class="portfolio-summary"><div><small>TOTAL ACUMULADO</small><strong>${money(total)}</strong></div><div><small>APORTES MENSAIS</small><strong>${money(monthly)}</strong></div><div class="portfolio-summary-objective"><small>OBJETIVO TOTAL</small><strong>${money(totalObjective)}</strong></div></div>
    <button class="primary-button submit-button portfolio-add-button" id="addInvestment">＋ Cadastrar investimento</button>
    <div class="portfolio-list-heading"><h3>Seus investimentos</h3><span>${items.length} cadastrado(s)</span></div>
    ${cards||'<div class="empty-bills portfolio-empty"><strong>Nenhum investimento cadastrado</strong><p>Cadastre seu primeiro investimento para acompanhar os aportes mensais e o patrimônio acumulado.</p></div>'}
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closePortfolio').addEventListener('click',close);
  document.querySelector('#portfolioBackdrop').addEventListener('click',e=>{if(e.target.id==='portfolioBackdrop')close();});
  document.querySelector('#addInvestment').addEventListener('click',showInvestmentRegistration);
  document.querySelector('#editBudgetIncome').addEventListener('click',()=>{
    const editor=document.querySelector('#budgetIncomeForm');
    editor.hidden=!editor.hidden;
    if(!editor.hidden){document.querySelector('#budgetIncomeInput').focus();editor.scrollIntoView({behavior:'smooth',block:'nearest'});}
  });
  document.querySelector('#budgetIncomeForm').addEventListener('submit',e=>{
    e.preventDefault();
    const value=Math.max(0,Number(document.querySelector('#budgetIncomeInput').value)||0);
    localStorage.setItem('mcf-monthly-income',String(value));
    showInvestmentsPortfolio();
  });
  root.querySelectorAll('[data-contribute]').forEach(btn=>btn.addEventListener('click',()=>{
    const list=load(),item=list.find(x=>x.id===btn.dataset.contribute);if(!item)return;
    const overlay=document.createElement('div');
    overlay.className='investment-action-modal-backdrop';
    overlay.innerHTML=`<section class="investment-action-modal" role="dialog" aria-modal="true" aria-labelledby="contributionTitle">
      <div class="investment-action-modal-head"><span class="investment-action-modal-icon">＋</span><button type="button" class="investment-action-close" aria-label="Fechar">×</button></div>
      <span class="modal-kicker">APORTE NO INVESTIMENTO</span><h3 id="contributionTitle">Registrar aporte</h3>
      <p>Informe quanto você adicionou ao investimento <strong>${escapeHtml(item.name)}</strong>.</p>
      <label for="contributionAmount">Valor do aporte (R$)</label><input id="contributionAmount" type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="0,00" autofocus>
      <div class="investment-action-modal-buttons"><button type="button" class="investment-action-cancel">Cancelar</button><button type="button" class="investment-action-confirm">Confirmar aporte</button></div>
    </section>`;
    root.appendChild(overlay);
    const input=overlay.querySelector('#contributionAmount');
    const close=()=>overlay.remove();
    overlay.querySelector('.investment-action-close').addEventListener('click',close);
    overlay.querySelector('.investment-action-cancel').addEventListener('click',close);
    overlay.addEventListener('click',e=>{if(e.target===overlay)close();});
    overlay.querySelector('.investment-action-confirm').addEventListener('click',()=>{
      const value=Number(String(input.value).replace(',','.'));
      if(!Number.isFinite(value)||value<=0){input.setCustomValidity('Informe um valor maior que zero.');input.reportValidity();return;}
      item.accumulated=Number((Number(item.accumulated||0)+value).toFixed(2));
      item.contributions=item.contributions||[];item.contributions.push({amount:value,date:new Date().toISOString()});
      save(list);showInvestmentsPortfolio();
    });
    setTimeout(()=>input.focus(),80);
  }));
  root.querySelectorAll('[data-history]').forEach(btn=>btn.addEventListener('click',()=>{
    const item=load().find(x=>x.id===btn.dataset.history);if(!item)return;
    const history=(item.contributions||[]).slice().reverse();
    const totalContributed=history.reduce((sum,x)=>sum+Number(x.amount||0),0);
    const overlay=document.createElement('div');
    overlay.className='investment-action-modal-backdrop';
    overlay.innerHTML=`<section class="investment-action-modal history-modal" role="dialog" aria-modal="true" aria-labelledby="historyTitle">
      <div class="investment-action-modal-head"><span class="investment-action-modal-icon history-modal-icon"><svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 2.64-6.36L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg></span><button type="button" class="investment-action-close" aria-label="Fechar">×</button></div>
      <span class="modal-kicker">MOVIMENTAÇÕES</span><h3 id="historyTitle">Histórico de aportes</h3><p>${escapeHtml(item.name)} · ${escapeHtml(item.bank||'Banco não informado')}</p>
      <div class="history-modal-summary"><small>TOTAL APORTADO NO HISTÓRICO</small><strong>${money(totalContributed)}</strong><small>${history.length} lançamento(s)</small></div>
      <div class="history-modal-list">${history.length?history.map(x=>`<div class="history-modal-row"><span class="history-modal-row-icon">↗</span><span><strong>Aporte realizado</strong><small>${new Date(x.date).toLocaleDateString('pt-BR')}</small></span><b>+${money(x.amount)}</b></div>`).join(''):'<div class="history-modal-empty">Nenhum aporte registrado ainda.</div>'}</div>
      <button type="button" class="investment-action-confirm history-modal-done">Fechar histórico</button>
    </section>`;
    root.appendChild(overlay);
    const close=()=>overlay.remove();
    overlay.querySelector('.investment-action-close').addEventListener('click',close);
    overlay.querySelector('.history-modal-done').addEventListener('click',close);
    overlay.addEventListener('click',e=>{if(e.target===overlay)close();});
  }));
}
function showInvestmentRegistration(){
  const root=document.querySelector('#modalRoot');
  root.innerHTML=`<div class="modal-backdrop" id="investmentRegisterBackdrop"><section class="account-modal investment-register-modal">
    <button class="modal-close" id="closeInvestmentRegister">×</button><span class="modal-kicker">NOVO INVESTIMENTO</span><h2>Cadastrar investimento</h2><p>Defina seu aporte mensal, instituição financeira e objetivo.</p>
    <form id="investmentRegisterForm">
      <label>Nome do investimento<input name="name" placeholder="Ex.: Reserva de emergência, CDB" maxlength="60" required></label>
      <label>Banco ou instituição<input name="bank" placeholder="Ex.: Nubank, Itaú, Banco do Brasil" maxlength="60" required></label>
      <label>Objetivo<input name="goal" placeholder="Ex.: Comprar um carro, aposentadoria" maxlength="100" required></label>
      <label>Valor do objetivo (R$)<input name="goalAmount" type="number" min="0" step="0.01" placeholder="Quanto deseja acumular"></label>
      <label>Valor que já está investido (R$)<input name="accumulated" type="number" min="0" step="0.01" value="0" required></label>
      <label>Aporte mensal fixo (R$)<input name="monthlyAmount" type="number" min="0.01" step="0.01" placeholder="Ex.: 300,00" required></label>
      <label>Dia do aporte mensal<input name="dueDay" type="number" min="1" max="28" value="5" required><small class="field-hint">Escolha um dia entre 1 e 28 para manter a recorrência mensal.</small></label>
      <button class="primary-button submit-button" type="submit">Salvar investimento <span>↗</span></button>
    </form>
  </section></div>`;
  const close=()=>showInvestmentsPortfolio();
  document.querySelector('#closeInvestmentRegister').addEventListener('click',close);
  document.querySelector('#investmentRegisterBackdrop').addEventListener('click',e=>{if(e.target.id==='investmentRegisterBackdrop')close();});
  document.querySelector('#investmentRegisterForm').addEventListener('submit',e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget);
    const list=JSON.parse(localStorage.getItem('mcf-investments')||'[]');
    const accumulated=Number(fd.get('accumulated'))||0;
    list.push({id:crypto.randomUUID(),name:String(fd.get('name')).trim(),bank:String(fd.get('bank')).trim(),goal:String(fd.get('goal')).trim(),goalAmount:Number(fd.get('goalAmount'))||0,accumulated,monthlyAmount:Number(fd.get('monthlyAmount')),dueDay:Number(fd.get('dueDay')),createdAt:new Date().toISOString(),contributions:accumulated>0?[{amount:accumulated,date:new Date().toISOString(),type:'initial'}]:[]});
    localStorage.setItem('mcf-investments',JSON.stringify(list));showInvestmentsPortfolio();
  });
}

function showInvestmentPage(){
  const root=document.querySelector('#modalRoot');
  const saved=localStorage.getItem('mcf-monthly-income')||'';
  const amount=Number(String(saved).replace(',','.'))||0;
  const defaults=[
    {name:'Necessidades',percent:50,desc:'Essenciais para viver',color:'#48a832',subtitle:'Essenciais para viver',goal:'Cobrir suas despesas essenciais e manter sua rotina funcionando.',tip:'Revise seus gastos fixos e elimine o que não for essencial.',items:['Moradia (aluguel ou financiamento)','Contas: água, luz, internet e gás','Alimentação','Transporte','Saúde','Seguros','Cuidados pessoais']},
    {name:'Desejos',percent:30,desc:'O que traz prazer e qualidade de vida',color:'#e5aa16',subtitle:'O que traz prazer e qualidade de vida',goal:'Aproveitar a vida sem sair do controle financeiro.',tip:'Gaste com o que realmente te faz feliz, mas com consciência!',items:['Lazer e hobbies','Restaurantes e delivery','Viagens','Assinaturas: streaming, música e apps','Compras pessoais','Presentes']},
    {name:'Poupança e investimentos',percent:20,desc:'O que garante seu futuro',color:'#2879bd',subtitle:'O que garante seu futuro',goal:'Construir segurança financeira e realizar seus sonhos.',tip:'Pague-se primeiro! Priorize seu futuro todos os meses.',items:['Poupança de emergência','Investimentos','Aposentadoria','Quitar dívidas','Metas de longo prazo: casa, carro e estudos']}
  ];
  let categories=defaults.map(x=>({...x}));
  try{
    const stored=JSON.parse(localStorage.getItem('mcf-investment-categories')||'null');
    if(Array.isArray(stored)&&stored.length===3)categories=stored.map((cat,i)=>({...defaults[i],...cat,items:defaults[i].items,name:String(cat.name||defaults[i].name).slice(0,40),percent:Number(cat.percent)||0}));
    else localStorage.setItem('mcf-investment-categories',JSON.stringify(categories));
  }catch(_){}
  const safeName=value=>escapeHtml(String(value||''));
  const totalPercent=()=>categories.reduce((sum,cat)=>sum+Number(cat.percent||0),0);
  const allocationMarkup=()=>categories.map((cat,i)=>`<article class="allocation-row strategy-allocation-card" style="--strategy-color:${cat.color}"><div class="allocation-top"><span><i style="background:${cat.color}"></i><strong>${safeName(cat.name)}</strong></span><b>${Number(cat.percent)}%</b></div><div class="allocation-track"><div style="width:${Math.max(0,Math.min(100,Number(cat.percent)||0))}%;background:${cat.color}"></div></div><small>${safeName(cat.desc)}</small><strong class="allocation-value" data-allocation="${i}">${formatMoney(amount*Number(cat.percent||0)/100)}</strong><div class="strategy-detail"><strong>INCLUI</strong><ul>${cat.items.map(item=>`<li>${safeName(item)}</li>`).join('')}</ul><div class="strategy-objective"><b>OBJETIVO</b><p>${safeName(cat.goal)}</p></div><div class="strategy-tip"><b>DICA</b><p>${safeName(cat.tip)}</p></div></div></article>`).join('');
  const settingsMarkup=()=>categories.map((cat,i)=>`<div class="investment-setting-row"><div class="investment-setting-heading"><span class="investment-color-dot" style="background:${cat.color}"></span><strong>Categoria ${i+1}</strong></div><label>Nome do item<input data-category-name="${i}" maxlength="40" value="${escapeAttr(cat.name)}" placeholder="Nome da categoria"></label><label>Percentual (%)<input data-category-percent="${i}" type="number" min="0" max="100" step="0.1" value="${Number(cat.percent)}"></label></div>`).join('');
  const render=()=>{
    root.innerHTML=`<div class="modal-backdrop" id="investmentBackdrop"><section class="account-modal investment-page">
      <div class="investment-header-actions"><button class="investment-settings-button" id="investmentSettings" aria-label="Configurar categorias" title="Configurar categorias"><span aria-hidden="true">⚙</span></button><button class="modal-close" id="closeInvestment" aria-label="Fechar">×</button></div>
      <span class="modal-kicker">PLANEJAMENTO FINANCEIRO</span><h2>Divisão da renda</h2><p>Informe sua renda mensal para distribuir o dinheiro conforme os percentuais definidos.</p>
      <label>Renda mensal (R$)<input id="investmentIncome" type="number" min="0" step="0.01" placeholder="Ex.: 3000,00" value="${escapeAttr(saved)}"></label>
      <div class="investment-total"><span>Distribuição total</span><strong id="investmentTotalPercent">${totalPercent().toLocaleString('pt-BR',{maximumFractionDigits:1})}%</strong></div>
      <div id="investmentAllocations">${allocationMarkup()}</div>
      <section class="investment-settings-panel" id="investmentSettingsPanel" hidden>
        <div class="investment-settings-title"><div><strong>Configurar categorias</strong><small>Personalize o nome e o percentual de cada item</small></div><button type="button" id="closeInvestmentSettings">Fechar</button></div>
        <div id="investmentSettingsRows">${settingsMarkup()}</div>
        <div class="investment-settings-total"><span>Total configurado</span><strong id="settingsPercentTotal">${totalPercent().toLocaleString('pt-BR',{maximumFractionDigits:1})}%</strong></div>
        <small class="investment-settings-hint" id="investmentSettingsHint">A soma dos percentuais precisa ser exatamente 100% para salvar.</small>
        <button type="button" class="primary-button submit-button" id="saveInvestmentSettings">Salvar configurações</button>
      </section>
      <button class="primary-button submit-button" id="saveInvestment">Salvar renda mensal <span>↗</span></button>
      <small class="investment-note">Os valores são calculados automaticamente com base na renda e nos percentuais configurados.</small>
    </section></div>`;
    document.querySelector('#closeInvestment').addEventListener('click',()=>root.innerHTML='');
    document.querySelector('#investmentBackdrop').addEventListener('click',e=>{if(e.target.id==='investmentBackdrop')root.innerHTML='';});
    document.querySelector('#investmentSettings').addEventListener('click',()=>{
      const panel=document.querySelector('#investmentSettingsPanel');
      panel.hidden=false;
      document.querySelector('#investmentSettings').classList.add('active');
      panel.scrollIntoView({behavior:'smooth',block:'nearest'});
    });
    document.querySelector('#closeInvestmentSettings').addEventListener('click',()=>{
      document.querySelector('#investmentSettingsPanel').hidden=true;
      document.querySelector('#investmentSettings').classList.remove('active');
    });
    const income=document.querySelector('#investmentIncome');
    income.addEventListener('input',updateAllocations);
    document.querySelectorAll('[data-category-name],[data-category-percent]').forEach(input=>input.addEventListener('input',()=>{
      const index=Number(input.dataset.categoryName??input.dataset.categoryPercent);
      if(input.hasAttribute('data-category-name'))categories[index].name=input.value;
      else categories[index].percent=Math.max(0,Number(input.value)||0);
      updateAllocations();
      const rows=document.querySelector('#investmentSettingsRows');
      rows.querySelectorAll('.investment-setting-row').forEach((row,i)=>{
        const title=row.querySelector('.investment-setting-heading strong');
        if(title)title.textContent=categories[i].name.trim()||'Categoria '+(i+1);
      });
    }));
    document.querySelector('#saveInvestmentSettings').addEventListener('click',()=>{
      const total=totalPercent();
      const validNames=categories.every(cat=>String(cat.name||'').trim());
      const hint=document.querySelector('#investmentSettingsHint');
      if(!validNames){hint.textContent='Preencha o nome de todos os itens.';hint.classList.add('error');return;}
      if(Math.abs(total-100)>0.001){hint.textContent='A soma atual é '+total.toLocaleString('pt-BR')+'%. Ajuste para chegar a 100%.';hint.classList.add('error');return;}
      localStorage.setItem('mcf-investment-categories',JSON.stringify(categories.map(cat=>({...cat,name:String(cat.name).trim(),percent:Number(cat.percent)}))));
      hint.textContent='Configurações salvas com sucesso!';hint.classList.remove('error');
      updateAllocations();
      appAlert('Categorias e percentuais atualizados!');
    });
    document.querySelector('#saveInvestment').addEventListener('click',()=>{
      const value=Math.max(0,Number(income.value)||0);
      localStorage.setItem('mcf-monthly-income',String(value));
      updateAllocations();
      appAlert('Renda mensal salva e distribuição atualizada.');
    });
    updateAllocations();
  };
  function updateAllocations(){
    const value=Math.max(0,Number(document.querySelector('#investmentIncome')?.value)||0);
    categories.forEach((cat,i)=>{
      const row=document.querySelectorAll('.allocation-row')[i];
      if(row){
        const title=row.querySelector('.allocation-top strong'),percent=row.querySelector('.allocation-top b');
        const bar=row.querySelector('.allocation-track div'),desc=row.querySelector('.allocation-row small'),money=row.querySelector('[data-allocation]');
        if(title)title.textContent=cat.name;
        if(percent)percent.textContent=Number(cat.percent)+'%';
        if(bar){bar.style.width=Math.max(0,Math.min(100,Number(cat.percent)||0))+'%';bar.style.background=cat.color;}
        if(desc)desc.textContent=cat.desc;
        if(money)money.textContent=formatMoney(value*Number(cat.percent||0)/100);
      }
    });
    const total=totalPercent();
    const label=total.toLocaleString('pt-BR',{maximumFractionDigits:1})+'%';
    const totalEl=document.querySelector('#investmentTotalPercent');
    const settingsTotal=document.querySelector('#settingsPercentTotal');
    if(totalEl)totalEl.textContent=label;
    if(settingsTotal)settingsTotal.textContent=label;
    totalEl?.classList.toggle('invalid',Math.abs(total-100)>0.001);
    settingsTotal?.classList.toggle('invalid',Math.abs(total-100)>0.001);
  }
  render();
}


function appDialog({title='Aviso',message='',kind='alert',value='',placeholder='',confirmText='Continuar'}={}){
 return new Promise(resolve=>{
  document.querySelector('#mcfDialogOverlay')?.remove();
  const overlay=document.createElement('div');overlay.id='mcfDialogOverlay';overlay.className='mcf-dialog-overlay';
  const safe=s=>escapeHtml(String(s??''));
  overlay.innerHTML=`<section class="mcf-dialog-card" role="dialog" aria-modal="true" aria-labelledby="mcfDialogTitle">
   <div class="mcf-dialog-icon">${kind==='confirm'?'?':kind==='prompt'?'✎':'✓'}</div>
   <span class="mcf-dialog-kicker">MEU CONTROLE & FINANÇAS</span><h3 id="mcfDialogTitle">${safe(title)}</h3>
   <p class="mcf-dialog-message">${safe(message)}</p>
   ${kind==='prompt'?'<label class="mcf-dialog-field"><input id="mcfDialogInput" type="text" maxlength="100" placeholder="'+safe(placeholder)+'" value="'+safe(value)+'"></label>':''}
   <div class="mcf-dialog-actions">${kind==='alert'?'<button type="button" class="mcf-dialog-primary" data-dialog-ok>Entendi</button>':'<button type="button" class="mcf-dialog-secondary" data-dialog-cancel>Cancelar</button><button type="button" class="mcf-dialog-primary" data-dialog-ok>'+safe(confirmText)+'</button>'}</div>
  </section>`;
  document.body.appendChild(overlay);
  const finish=result=>{overlay.remove();resolve(result);};
  overlay.querySelector('[data-dialog-ok]').addEventListener('click',()=>finish(kind==='prompt'?overlay.querySelector('#mcfDialogInput').value:true));
  overlay.querySelector('[data-dialog-cancel]')?.addEventListener('click',()=>finish(kind==='prompt'?null:false));
  overlay.addEventListener('click',e=>{if(e.target===overlay)finish(kind==='prompt'?null:false);});
  const input=overlay.querySelector('#mcfDialogInput');if(input){input.focus();input.select();input.addEventListener('keydown',e=>{if(e.key==='Enter')finish(input.value);if(e.key==='Escape')finish(null);});}
 });
}
function appAlert(message,title='Aviso'){return appDialog({title,message,kind:'alert'});}
function appConfirm(message,title='Confirmação'){return appDialog({title,message,kind:'confirm',confirmText:'Confirmar'});}
function appPrompt(message,value='',title='Informação'){return appDialog({title,message,kind:'prompt',value,placeholder:'Digite aqui',confirmText:'Salvar'});}

function showProfileModal(){
  const root=document.querySelector('#modalRoot');
  const email=localStorage.getItem('mcf-user-email')||'';
  const name=localStorage.getItem('mcf-user-name')||email.split('@')[0]||'Usuário';
  const photo=localStorage.getItem('mcf-profile-photo')||'';
  const plan=localStorage.getItem('mcf-plan')||'free';
  root.innerHTML=`<div class="modal-backdrop profile-backdrop" id="profileBackdrop"><section class="account-modal profile-page profile-page-modern">
    <div class="profile-modal-top"><span class="modal-kicker">CENTRAL DA CONTA <i></i> CONFIGURAÇÕES</span><button class="modal-close" id="closeProfile" aria-label="Fechar">×</button></div>
    <div class="profile-title-row"><div><h2>Seu perfil</h2><p>Gerencie seus dados, segurança e preferências de acesso.</p></div><span class="profile-shield" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3 20 6v5c0 5-3.4 8.2-8 10-4.6-1.8-8-5-8-10V6l8-3Z"/><path d="m8.5 12 2.2 2.2 4.8-5"/></svg></span></div>
    <div class="profile-identity-card"><div class="profile-photo-editor"><div class="profile-photo-preview">${photo?'<img src="'+escapeAttr(photo)+'" alt="Foto do perfil">':initials(name)}</div><label class="photo-upload"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h3l1.5-2h7L17 7h3v12H4z"/><circle cx="12" cy="13" r="3.5"/></svg><span>Alterar foto</span><input id="profilePhotoInput" type="file" accept="image/*" hidden></label></div><div class="profile-identity-copy"><strong>${escapeHtml(name)}</strong><small>${escapeHtml(email)}</small><span><i></i> Conta protegida</span></div></div>
    <div class="profile-section-heading"><span>01</span><h3>Dados pessoais</h3><small>INFORMAÇÕES</small></div>
    <form id="profileForm" class="profile-form-modern"><label>Nome completo<input name="name" value="${escapeAttr(name)}" required maxlength="70" autocomplete="name"></label><label>E-mail de acesso<input value="${escapeAttr(email)}" disabled></label><button class="primary-button submit-button profile-save-button" type="submit"><span>Salvar alterações</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6"/></svg></button></form>
    <div class="profile-section-heading"><span>02</span><h3>Segurança</h3><small>PROTEÇÃO</small></div>
    <button class="menu-option profile-option-modern" id="changePassword"><span class="menu-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></svg></span><span><strong>Alterar senha</strong><small>Atualize sua senha de acesso</small></span><b>›</b></button>
    <div class="profile-section-heading"><span>03</span><h3>Meu plano</h3><small>ASSINATURA</small></div>
    <div class="current-plan current-plan-modern"><span class="plan-symbol"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.4 5.1L20 9l-4 4 .9 5.7L12 16l-4.9 2.7L8 13l-4-4 5.6-.9L12 3Z"/></svg></span><span class="current-plan-copy"><small>PLANO ATUAL</small><strong>${plan==='paid'?'Premium':'Gratuito'}</strong></span><span class="plan-tag">${plan==='paid'?'PREMIUM':'BÁSICO'}</span></div>
    <button class="menu-option profile-option-modern" id="updatePlan"><span class="menu-option-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 21 12l-9 9-9-9 9-9Z"/><path d="M12 8v8M8 12h8"/></svg></span><span><strong>Atualizar plano</strong><small>Conheça os recursos do plano pago</small></span><b>›</b></button>
    <div class="profile-logout-area"><div><strong>Deseja sair da sua conta?</strong><small>Você poderá entrar novamente quando quiser.</small></div><button class="profile-logout-button" id="logoutBtn"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3h-6"/></svg><span>Sair da conta</span></button></div>
    <button type="button" class="profile-delete-account-link" id="deleteAccountBtn">Excluir conta</button>
    <p class="profile-security-note"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 20 6v5c0 5-3.4 8.2-8 10-4.6-1.8-8-5-8-10V6l8-3Z"/></svg> Sua sessão é protegida e seus dados financeiros permanecem salvos.</p>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeProfile').addEventListener('click',close);
  document.querySelector('#profileBackdrop').addEventListener('click',e=>{if(e.target.id==='profileBackdrop')close();});
  document.querySelector('#profilePhotoInput').addEventListener('change',e=>{
    const file=e.target.files?.[0];if(!file)return;
    if(file.size>2*1024*1024){appAlert('Escolha uma foto de até 2 MB.');return;}
    const reader=new FileReader();reader.onload=()=>{localStorage.setItem('mcf-profile-photo',String(reader.result));showProfileModal();};reader.readAsDataURL(file);
  });
  document.querySelector('#profileForm').addEventListener('submit',async e=>{
    e.preventDefault();const newName=String(new FormData(e.currentTarget).get('name')).trim();
    try{if(supabase){const {error}=await supabase.auth.updateUser({data:{full_name:newName}});if(error)throw error;}
      localStorage.setItem('mcf-user-name',newName);appAlert('Perfil atualizado com sucesso.');close();await render();
    }catch(err){appAlert(err.message||'Não foi possível atualizar o perfil.');}
  });
  document.querySelector('#changePassword').addEventListener('click',showPasswordChange);
  document.querySelector('#updatePlan').addEventListener('click',showPlanOptions);
  document.querySelector('#deleteAccountBtn').addEventListener('click',()=>{
    root.insertAdjacentHTML('beforeend',`<div class="logout-confirm-backdrop" id="deleteAccountBackdrop"><section class="logout-confirm-card delete-account-card" role="dialog" aria-modal="true" aria-labelledby="deleteAccountTitle"><span class="logout-confirm-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M5 7l1 14h12l1-14M9 7V4h6v3"/></svg></span><span class="modal-kicker">SOLICITAÇÃO DE SEGURANÇA</span><h3 id="deleteAccountTitle">Solicitar exclusão da conta?</h3><p>Sua conta continuará ativa durante 24 horas. Enviaremos um e-mail com um botão para cancelar a solicitação. Se não houver cancelamento dentro desse prazo, sua conta e os dados financeiros vinculados serão excluídos permanentemente.</p><label class="delete-account-confirm-label">Digite <strong>EXCLUIR</strong> para confirmar<input id="deleteAccountPhrase" type="text" autocomplete="off" placeholder="Digite EXCLUIR"></label><div class="logout-confirm-actions"><button type="button" class="logout-cancel" id="cancelDeleteAccount">Voltar</button><button type="button" class="logout-confirm delete-account-confirm" id="confirmDeleteAccount" disabled>Enviar solicitação</button></div><small class="logout-error" id="deleteAccountError" role="status"></small></section></div>`);
    const overlay=root.querySelector('#deleteAccountBackdrop');
    const closeDelete=()=>overlay?.remove();
    root.querySelector('#cancelDeleteAccount').addEventListener('click',closeDelete);
    overlay.addEventListener('click',event=>{if(event.target===overlay)closeDelete();});
    const phrase=root.querySelector('#deleteAccountPhrase');
    const confirmButton=root.querySelector('#confirmDeleteAccount');
    phrase.addEventListener('input',()=>{confirmButton.disabled=phrase.value.trim().toUpperCase()!=='EXCLUIR';});
    confirmButton.addEventListener('click',async()=>{
      const errorBox=root.querySelector('#deleteAccountError');
      confirmButton.disabled=true;phrase.disabled=true;confirmButton.textContent='Enviando e-mail...';
      try{
        if(!supabase)throw new Error('Serviço de conta indisponível. Tente novamente mais tarde.');
        const {data,error}=await supabase.functions.invoke('request-account-deletion',{body:{}});
        if(error)throw error;
        if(data?.error)throw new Error(data.error);
        const deadline=data?.expiresAt?new Date(data.expiresAt).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'}):'daqui a 24 horas';
        overlay.innerHTML=`<section class="logout-confirm-card delete-account-card" role="dialog" aria-modal="true"><span class="logout-confirm-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg></span><span class="modal-kicker">E-MAIL ENVIADO</span><h3>Confira sua caixa de entrada</h3><p>Enviamos para <strong>${escapeHtml(localStorage.getItem('mcf-user-email')||'seu e-mail cadastrado')}</strong> um link seguro para cancelar a exclusão. Sua conta continua ativa.</p><p><strong>Prazo previsto:</strong> ${escapeHtml(deadline)}. Se você não cancelar até lá, a exclusão será processada automaticamente.</p><div class="logout-confirm-actions"><button type="button" class="logout-cancel" id="closeDeletionNotice">Entendi</button></div></section>`;
        overlay.querySelector('#closeDeletionNotice').addEventListener('click',closeDelete);
      }catch(error){
        errorBox.textContent=error.message||'Não foi possível enviar o e-mail. Tente novamente.';
        phrase.disabled=false;confirmButton.disabled=phrase.value.trim().toUpperCase()!=='EXCLUIR';confirmButton.textContent='Enviar solicitação';
      }
    });
  });
  document.querySelector('#logoutBtn').addEventListener('click',()=>{
    root.insertAdjacentHTML('beforeend',`<div class="logout-confirm-backdrop" id="logoutConfirmBackdrop"><section class="logout-confirm-card" role="dialog" aria-modal="true" aria-labelledby="logoutConfirmTitle"><span class="logout-confirm-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3h-6"/></svg></span><span class="modal-kicker">SESSÃO SEGURA</span><h3 id="logoutConfirmTitle">Sair da sua conta?</h3><p>Seus lançamentos e informações financeiras continuarão salvos. Você poderá entrar novamente quando quiser.</p><div class="logout-confirm-actions"><button type="button" class="logout-cancel" id="cancelLogout">Continuar conectado</button><button type="button" class="logout-confirm" id="confirmLogout"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3h-6"/></svg> Sair agora</button></div><small class="logout-error" id="logoutError" role="status"></small></section></div>`);
    const overlay=root.querySelector('#logoutConfirmBackdrop');
    const closeConfirm=()=>overlay?.remove();
    root.querySelector('#cancelLogout').addEventListener('click',closeConfirm);
    overlay.addEventListener('click',event=>{if(event.target===overlay)closeConfirm();});
    root.querySelector('#confirmLogout').addEventListener('click',async()=>{
      const button=root.querySelector('#confirmLogout'),errorBox=root.querySelector('#logoutError');
      button.disabled=true;button.innerHTML='<span class="logout-spinner"></span> Encerrando sessão...';
      try{
        await flushUserDataWrites(activeDataUserId);
        if(supabase){const {error}=await supabase.auth.signOut();if(error)throw error;}
        activeDataUserId=null;initializedDataUserId=null;cloudSyncUser=null;root.innerHTML='';screen='welcome';mode='login';notice='';
        await render();
      }catch(error){
        errorBox.textContent=error.message||'Não foi possível sair. Tente novamente.';
        button.disabled=false;
        button.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h6a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3h-6"/></svg> Sair agora';
      }
    });
  });
}
function showPasswordChange(){
  const root=document.querySelector('#modalRoot');
  root.innerHTML=`<div class="modal-backdrop" id="passwordBackdrop"><section class="account-modal"><button class="modal-close" id="closePassword">×</button><span class="modal-kicker">SEGURANÇA</span><h2>Alterar senha</h2><form id="passwordForm"><label>Nova senha<input name="password" type="password" minlength="8" required placeholder="Mínimo de 8 caracteres"></label><label>Confirmar nova senha<input name="confirm" type="password" minlength="8" required placeholder="Digite novamente"></label><button class="primary-button submit-button" type="submit">Atualizar senha <span>↗</span></button></form></section></div>`;
  const close=()=>showProfileModal();document.querySelector('#closePassword').addEventListener('click',close);
  document.querySelector('#passwordBackdrop').addEventListener('click',e=>{if(e.target.id==='passwordBackdrop')close();});
  document.querySelector('#passwordForm').addEventListener('submit',async e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget),p=String(fd.get('password')),confirm=String(fd.get('confirm'));
    if(p!==confirm){appAlert('As senhas não coincidem.');return;}
    try{const {error}=await supabase.auth.updateUser({password:p});if(error)throw error;appAlert('Senha alterada com sucesso.');showProfileModal();}
    catch(err){appAlert(err.message||'Não foi possível alterar a senha.');}
  });
}
async function getCurrentEntitlement(){
  if(!supabase)return {plan:'free',cloud_enabled:false,ads_enabled:true,master_override:false};
  const {data:{user}}=await supabase.auth.getUser();
  if(!user)return {plan:'free',cloud_enabled:false,ads_enabled:true,master_override:false};
  const {data}=await supabase.from('mcf_user_entitlements').select('plan,cloud_enabled,ads_enabled,master_override').eq('user_id',user.id).maybeSingle();
  return data||{plan:'free',cloud_enabled:false,ads_enabled:true,master_override:false};
}
async function showPlanOptions(){
  const root=document.querySelector('#modalRoot');
  const {data:{user}}=await supabase.auth.getUser();
  const isMaster=String(user?.email||'').toLowerCase()==='thallesinvestimentos.oficial@gmail.com';
  const entitlement=await getCurrentEntitlement();
  const plans=[
    {id:'free',name:'Gratuito',price:'R$ 0',desc:'Para começar',features:['Dados salvos no aparelho','Anúncios ADS','Recursos limitados']},
    {id:'basic',name:'Básico',price:'R$ 15/mês',desc:'Organização financeira com nuvem',features:['Dados salvos e sincronizados na nuvem','Anúncios ADS','Cadastro e gerenciamento de contas','Contas fixas e parceladas','Registro de despesas do dia a dia','Controle de parcelas e pagamentos','Resumo mensal de contas','Contas pendentes e próximas do vencimento','Empréstimos e compromissos financeiros','Cadastro de investimentos e aportes','Planejamento financeiro 50/30/20','Perfil e configurações da conta','Notificações e central de ajuda']},
    {id:'medium',name:'Médio',price:'R$ 25/mês',desc:'Tudo do Básico, sem anúncios',features:['Todos os recursos do Básico','Dados salvos e sincronizados na nuvem','Sem anúncios ADS','Cadastro e gerenciamento de contas','Contas fixas e parceladas','Registro de despesas do dia a dia','Controle de parcelas e pagamentos','Resumo mensal e contas pendentes','Empréstimos e compromissos financeiros','Investimentos, aportes e objetivos','Planejamento financeiro 50/30/20','Notificações, perfil e configurações']},
    {id:'advanced',name:'Avançado',price:'R$ 40/mês',desc:'A experiência completa',features:['Todas as funções do aplicativo','Cadastro, edição e organização de contas','Contas fixas, parceladas e pagamentos','Registro e acompanhamento de despesas diárias','Histórico e resumo mensal de contas','Painel de contas pendentes e vencimentos','Controle de empréstimos e parcelas','Carteira de investimentos, aportes e metas','Planejamento financeiro 50/30/20','Carrinho de compras liberado','Lista de compras com quantidade e unidade','Cadastro de produtos personalizados','Registro de preços e histórico de preços','Sincronização e armazenamento na nuvem','Sem anúncios ADS','Perfil, configurações, notificações e suporte']},
    {id:'lifetime',name:'Compra permanente',price:'R$ 115 único',desc:'Acesso permanente às funções completas',features:['Todas as funções do Avançado','Carrinho de compras liberado','Lista de compras e produtos personalizados','Histórico de preços dos produtos','Contas, despesas, parcelas e pagamentos','Empréstimos e investimentos','Planejamento e resumos financeiros','Sem anúncios ADS','Dados salvos no aparelho','Nuvem opcional por R$ 10/mês']}
  ];
  const planLabel={free:'Gratuito',basic:'Básico',medium:'Médio',advanced:'Avançado',lifetime:'Permanente'};
  root.innerHTML=`<div class="modal-backdrop" id="plansBackdrop"><section class="account-modal plans-page plans-page-modern"><button class="modal-close" id="closePlans">×</button><span class="modal-kicker">PLANOS · MEU CONTROLE & FINANÇAS</span><h2>Encontre seu plano</h2><p>Escolha o nível de recursos ideal para organizar sua vida financeira.</p><div class="plan-current-banner"><small>SEU PLANO ATUAL</small><strong>${planLabel[entitlement.plan]||'Gratuito'}${isMaster?' · MODO MASTER':''}</strong></div><div class="plans-grid">${plans.map(p=>`<article class="plan-card ${entitlement.plan===p.id?'selected':''} ${p.id==='advanced'?'plan-highlight':''}"><span class="plan-tag">${entitlement.plan===p.id?'PLANO ATUAL':p.id==='lifetime'?'PAGAMENTO ÚNICO':p.id.toUpperCase()}</span><h3>${p.name}</h3><strong class="plan-price">${p.price}</strong><small>${p.desc}</small><ul>${p.features.map(f=>'<li>'+f+'</li>').join('')}</ul>${isMaster?`<button class="primary-button submit-button master-plan-select" data-master-plan="${p.id}">${entitlement.plan===p.id?'Plano selecionado':'Testar este plano'}</button>`: `<button class="primary-button submit-button" disabled>${entitlement.plan===p.id?'Plano atual':'Contratação em breve'}</button>`}</article>`).join('')}</div>${isMaster?'<div class="master-test-note"><strong>Modo de teste Master</strong><p>Você pode alternar entre todos os planos sem cobrança. Essa permissão é exclusiva da sua conta.</p></div>':''}<small class="plan-note">A contratação e os pagamentos serão ativados após a integração do meio de pagamento. Nenhuma cobrança é realizada nesta tela.</small></section></div>`;
  const close=()=>showProfileModal();root.querySelector('#closePlans').addEventListener('click',close);
  root.querySelector('#plansBackdrop').addEventListener('click',e=>{if(e.target.id==='plansBackdrop')close();});
  root.querySelectorAll('[data-master-plan]').forEach(button=>button.addEventListener('click',async()=>{
    button.disabled=true;button.textContent='Aplicando...';
    const {data,error}=await supabase.rpc('mcf_master_set_test_plan',{p_plan:button.dataset.masterPlan});
    if(error){button.disabled=false;button.textContent='Tentar novamente';appAlert(error.message);return;}
    localStorage.setItem('mcf-plan',data.plan);
    await showPlanOptions();
  }));
}

async function showMenuModal(){
  const root=document.querySelector('#modalRoot');
  const {data:{user}}=await supabase.auth.getUser();
  const isMaster=String(user?.email||'').toLowerCase()==='thallesinvestimentos.oficial@gmail.com';
  root.innerHTML=`<div class="modal-backdrop" id="modalBackdrop"><section class="account-modal menu-modal">
    <button class="modal-close" id="closeModal">×</button><span class="modal-kicker">MENU PRINCIPAL</span><h2>Menu</h2><p>Escolha uma opção para continuar.</p>
    <button class="menu-option" id="registerDebit"><span class="menu-option-icon">＋</span><span><strong>Registrar débito</strong><small>Registre despesas, contas a pagar e parcelas</small></span><b>›</b></button>
    <button class="menu-option" id="openSettings"><span class="menu-option-icon">⚙</span><span><strong>Configurações</strong><small>Notificações, som e gerenciamento de contas</small></span><b>›</b></button>
    <button class="menu-option" id="openHelp"><span class="menu-option-icon">✦</span><span><strong>Ajuda e guia do aplicativo</strong><small>Entenda cada área e como utilizar os recursos</small></span><b>›</b></button>
    <button class="menu-option" id="openAboutApp"><span class="menu-option-icon">ⓘ</span><span><strong>Informações sobre o aplicativo</strong><small>Conheça o aplicativo e sua desenvolvedora</small></span><b>›</b></button>
    ${isMaster?'<button class="menu-option master-support-option" id="openSupportAdmin"><span class="menu-option-icon">✉</span><span><strong>Central de Suporte · MASTER</strong><small>Mensagens, respostas e solicitações dos usuários</small></span><b>›</b></button>':''}
  </section></div>`;
  document.querySelector('#closeModal').addEventListener('click',()=>root.innerHTML='');
  document.querySelector('#modalBackdrop').addEventListener('click',e=>{if(e.target.id==='modalBackdrop')root.innerHTML='';});
  document.querySelector('#registerDebit').addEventListener('click',showRegistrationChoice);
  document.querySelector('#openSettings').addEventListener('click',showSettingsPage);
  document.querySelector('#openHelp').addEventListener('click',showHelpPage);
  document.querySelector('#openAboutApp').addEventListener('click',showAboutAppPage);
  document.querySelector('#openSupportAdmin')?.addEventListener('click',showSupportAdminPage);
}
async function showSupportAdminPage(){
  const root=document.querySelector('#modalRoot');
  const {data:{user}}=await supabase.auth.getUser();
  if(String(user?.email||'').toLowerCase()!=='thallesinvestimentos.oficial@gmail.com'){root.innerHTML='';return;}
  let inboxChannel=null;
  const close=()=>{if(inboxChannel)supabase.removeChannel(inboxChannel);root.innerHTML='';};
  root.innerHTML=`<div class="modal-backdrop" id="supportAdminBackdrop"><section class="account-modal support-admin-page"><button class="modal-close" id="closeSupportAdmin">×</button><span class="modal-kicker">ÁREA RESTRITA · MASTER</span><h2>Central de Suporte</h2><p>Mensagens enviadas pelos usuários do aplicativo. As novas solicitações aparecem aqui.</p><div class="support-admin-toolbar"><span id="supportAdminCount">Carregando solicitações...</span><button type="button" class="app-update-now" id="refreshSupportAdmin">Atualizar mensagens ↻</button></div><div id="supportAdminList" class="support-admin-list">Carregando mensagens...</div></section></div>`;
  root.querySelector('#closeSupportAdmin').addEventListener('click',close);
  root.querySelector('#supportAdminBackdrop').addEventListener('click',e=>{if(e.target.id==='supportAdminBackdrop')close();});
  const list=root.querySelector('#supportAdminList');
  const count=root.querySelector('#supportAdminCount');
  async function loadMessages(){
    list.innerHTML='<div class="search-empty-state">Carregando mensagens...</div>';
    const {data:messages,error}=await supabase.from('mcf_support_messages').select('*').order('created_at',{ascending:false}).limit(100);
    if(error){list.textContent='Não foi possível carregar as mensagens: '+error.message;count.textContent='Falha ao carregar';return;}
    count.textContent=(messages?.length||0)+' solicitação(ões) recebida(s)';
    if(!messages?.length){list.innerHTML='<div class="search-empty-state">Ainda não há mensagens de usuários.</div>';return;}
    list.innerHTML=messages.map(item=>{const closed=['resolvido','encerrado_automaticamente','fechado','concluido','encerrado'].includes(String(item.status||'').toLowerCase());const labels={novo:'Aguardando atendimento',respondido:'Respondido',aguardando_master:'Aguardando MASTER',resolvido:'Resolvido',encerrado_automaticamente:'Encerrado automaticamente'};return `<article class="support-ticket"><div class="support-ticket-head"><span class="support-ticket-type">${escapeHtml(item.category)}</span><span class="support-ticket-status">${escapeHtml(labels[item.status]||item.status||'novo')}</span></div><h3>${escapeHtml(item.subject)}</h3><p>${escapeHtml(item.message)}</p><small>${escapeHtml(item.user_name||'Usuário')} · ${escapeHtml(item.user_email||'E-mail não informado')} · ${new Date(item.created_at).toLocaleString('pt-BR')}</small>${closed?'<div class="support-closed-notice">Chamado finalizado</div>':'<button type="button" class="primary-button submit-button support-resolve-button" data-resolve-ticket="'+item.id+'">Marcar como resolvido ✓</button>'}<div class="support-thread" data-thread="${item.id}">Carregando conversa...</div>${closed?'':'<form class="support-reply-form" data-reply-form="'+item.id+'"><textarea name="reply" rows="3" maxlength="3000" placeholder="Escreva sua resposta para o usuário..." required></textarea><button class="primary-button submit-button" type="submit">Responder usuário ↗</button></form>'}</article>`;}).join('');
    list.querySelectorAll('[data-resolve-ticket]').forEach(button=>button.addEventListener('click',async()=>{
      const ticketId=button.dataset.resolveTicket;button.disabled=true;button.textContent='Finalizando...';
      const {data,error}=await supabase.rpc('mcf_master_resolve_support_ticket',{p_message_id:ticketId});
      if(error||data!==true){button.disabled=false;button.textContent='Não foi possível finalizar. Tente novamente';return;}
      await loadMessages();
    }));
    for(const item of messages){
      const thread=list.querySelector(`[data-thread="${item.id}"]`);
      const {data:replies,error:repliesError}=await supabase.from('mcf_support_replies').select('*').eq('message_id',item.id).order('created_at',{ascending:true});
      if(repliesError){thread.textContent='Não foi possível carregar as respostas.';continue;}
      thread.innerHTML=(replies||[]).map(reply=>'<div class="support-reply '+(reply.is_master?'from-master':'from-user')+'"><strong>'+(reply.is_master?'Você · MASTER':'Usuário')+'</strong><p>'+escapeHtml(reply.message)+'</p><small>'+new Date(reply.created_at).toLocaleString('pt-BR')+'</small></div>').join('')||'<small>Sem respostas ainda.</small>';
      if(['resolvido','encerrado_automaticamente','fechado','concluido','encerrado'].includes(String(item.status||'').toLowerCase()))continue;
      list.querySelector('[data-reply-form="'+item.id+'"]').addEventListener('submit',async e=>{
        e.preventDefault();const form=e.currentTarget,button=form.querySelector('button'),value=String(new FormData(form).get('reply')||'').trim();if(!value)return;button.disabled=true;button.textContent='Enviando resposta...';
        const {error:replyError}=await supabase.from('mcf_support_replies').insert({message_id:item.id,author_id:user.id,is_master:true,message:value});
        if(replyError){button.disabled=false;button.textContent='Falha ao enviar. Tente novamente';return;}
        const {error:updateError}=await supabase.from('mcf_support_messages').update({status:'respondido',replied_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('id',item.id);
        if(updateError)console.warn('Resposta enviada, mas o status não foi atualizado:',updateError.message);
        await loadMessages();
      });
    }
  }
  root.querySelector('#refreshSupportAdmin').addEventListener('click',loadMessages);
  inboxChannel=supabase.channel('master-support-admin-inbox')
    .on('postgres_changes',{event:'INSERT',schema:'public',table:'mcf_support_messages'},()=>{playSupportAlert();loadMessages();})
    .subscribe();
  await loadMessages();
}
function showAboutAppPage(){
  const root=document.querySelector('#modalRoot');
  root.innerHTML=`<div class="modal-backdrop" id="aboutAppBackdrop"><section class="account-modal about-app-page">
    <button class="modal-close" id="closeAboutApp" aria-label="Fechar">×</button>
    <span class="modal-kicker">INFORMAÇÕES DO APLICATIVO</span>
    <div class="about-app-brand"><span class="brand-mark large"><i></i><i></i><i></i></span></div>
    <h2>Meu Controle &amp; Finanças</h2>
    <p>Seu espaço para organizar e acompanhar sua vida financeira em um só lugar.</p>
    <div class="about-info-grid">
      <article class="about-info-item"><span>VERSÃO</span><strong>2026.12.07.05</strong><small>Versão atual do aplicativo</small></article>
      <article class="about-info-item"><span>DESENVOLVIMENTO</span><strong>UPCODE DIGITAL</strong><small>Aplicativo desenvolvido pela Upcode Digital</small></article>
    </div>
    <div class="about-details-card">
      <h3>O que o aplicativo faz</h3>
      <ul>
        <li>Organiza contas a pagar, despesas fixas e parceladas.</li>
        <li>Acompanha vencimentos, pagamentos e o resumo financeiro mensal.</li>
        <li>Ajuda a planejar a divisão da renda.</li>
        <li>Registra empréstimos, parcelas e saldo devedor.</li>
        <li>Permite acompanhar investimentos, aportes e objetivos.</li>
        <li>Oferece lista de compras, notificações e suporte ao usuário.</li>
      </ul>
    </div>
    <div class="about-security-card">
      <h3><span>♢</span> Privacidade e segurança dos dados</h3>
      <p>Seus registros são associados à sua conta e armazenados de forma individual. As regras de segurança do banco de dados restringem cada usuário aos próprios registros; outros usuários não podem consultar os seus dados pelo aplicativo.</p>
      <p>As informações são protegidas durante a transmissão por conexão segura (HTTPS) e o armazenamento em nuvem utiliza os mecanismos de criptografia e proteção do provedor.</p>
      <p>O aplicativo não publica seus dados financeiros. A equipe de suporte recebe apenas as informações que você decidir enviar em um chamado. Não compartilhe sua senha com ninguém.</p>
    </div>
    <small class="about-app-footer">Obrigado por confiar no Meu Controle &amp; Finanças.</small>
  </section></div>`;
  const close=()=>root.innerHTML='';
  root.querySelector('#closeAboutApp').addEventListener('click',close);
  root.querySelector('#aboutAppBackdrop').addEventListener('click',e=>{if(e.target.id==='aboutAppBackdrop')close();});
}
function showHelpPage(){
  const root=document.querySelector('#modalRoot');
  root.innerHTML=`<div class="modal-backdrop" id="helpBackdrop"><section class="account-modal help-page">
    <button class="modal-close" id="closeHelp" aria-label="Fechar">×</button>
    <span class="modal-kicker">CENTRAL DE AJUDA</span><h2>Como usar o aplicativo</h2>
    <p>Um guia rápido para encontrar cada recurso e manter sua vida financeira organizada.</p>
    <div class="help-section"><h3>⌂ Início</h3><p>Veja o resumo financeiro do mês, o status das contas, valores pagos e o que ainda falta pagar.</p></div>
    <div class="help-section"><h3>▤ Débitos</h3><p>Cadastre contas fixas, despesas, compras parceladas e acompanhe vencimentos. Abra um lançamento para consultar detalhes, pagamentos e informações cadastradas.</p></div>
    <div class="help-section"><h3>♧ Empréstimos</h3><p>Registre empréstimos, valor contratado, parcelas, pagamentos e saldo devedor. Em empréstimos CLT, use o interruptor CLT para mantê-los fora do resumo de gastos mensais.</p></div>
    <div class="help-section"><h3>◈ Meus investimentos</h3><p>Cadastre onde investe, valor acumulado, aporte mensal, dia do aporte e objetivo total. Registre novos aportes e consulte o histórico para acompanhar o progresso.</p></div>
    <div class="help-section"><h3>＋ Registrar débito</h3><p>Use esta opção para adicionar uma nova conta ou despesa. Escolha o tipo de lançamento para abrir o formulário correspondente.</p></div>
    <div class="help-section"><h3>⚙ Configurações</h3><p>Gerencie suas contas cadastradas, preferências de notificações e sons do aplicativo.</p></div>
    <div class="help-section"><h3>⌕ Busca, notificações e suporte</h3><p>A busca ajuda a localizar lançamentos por nome ou palavra-chave. As notificações reúnem avisos importantes e vencimentos. O suporte é o canal para relatar problemas e enviar sugestões.</p></div>
    <div class="help-tip"><strong>Dica:</strong> mantenha os lançamentos atualizados e registre os pagamentos para que os resumos e saldos reflitam melhor sua situação financeira.</div>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeHelp').addEventListener('click',close);
  document.querySelector('#helpBackdrop').addEventListener('click',e=>{if(e.target.id==='helpBackdrop')close();});
}
function showSettingsPage(){
  const root=document.querySelector('#modalRoot');
  const notifications=localStorage.getItem('mcf-notifications')==='true';
  const sound=localStorage.getItem('mcf-sound')!=='false';
  root.innerHTML=`<div class="modal-backdrop" id="settingsBackdrop"><section class="account-modal settings-page">
    <button class="modal-close" id="closeSettings">×</button><span class="modal-kicker">PREFERÊNCIAS DO APLICATIVO</span><h2>⚙ Configurações</h2><p>Personalize os avisos e gerencie suas contas a pagar.</p>
    <div class="settings-group"><h3>Notificações</h3><div class="setting-row"><span><strong>Receber notificações Push</strong><small>Alertas de vencimento mesmo com o aplicativo fechado</small></span><button class="toggle-switch ${notifications?'is-on':''}" id="notificationToggle" role="switch" aria-checked="${notifications}" aria-label="Ativar notificações"><i></i></button></div>
    <div class="setting-row"><span><strong>Som</strong><small>Ativar ou desativar sons do aplicativo</small></span><button class="toggle-switch ${sound?'is-on':''}" id="soundToggle" role="switch" aria-checked="${sound}" aria-label="Ativar sons"><i></i></button></div></div>
    <div class="settings-group"><h3>Central de notificações</h3><button class="menu-option" id="openNotificationCenter"><span class="menu-option-icon">◉</span><span><strong>Ver histórico de avisos</strong><small>Consulte vencimentos e alertas recebidos</small></span><b>›</b></button></div>
    <div class="settings-group"><h3>Minhas contas</h3><button class="menu-option" id="manageBills"><span class="menu-option-icon">▤</span><span><strong>Editar minhas contas</strong><small>Alterar informações ou excluir contas cadastradas</small></span><b>›</b></button></div>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeSettings').addEventListener('click',close);
  document.querySelector('#settingsBackdrop').addEventListener('click',e=>{if(e.target.id==='settingsBackdrop')close();});
  document.querySelector('#notificationToggle').addEventListener('click',async()=>{
    const next=localStorage.getItem('mcf-notifications')!=='true';
    try {
      if (next) await enablePushNotifications();
      else await disablePushNotifications();
      showSettingsPage();
    } catch (error) { appAlert(error.message || 'Não foi possível configurar as notificações.'); }
  });
  document.querySelector('#soundToggle').addEventListener('click',()=>{
    localStorage.setItem('mcf-sound',String(localStorage.getItem('mcf-sound')==='false'));showSettingsPage();
  });
  document.querySelector('#manageBills').addEventListener('click',showManageBills);
  document.querySelector('#openNotificationCenter').addEventListener('click',showNotificationsPage);
}
function showManageBills(){
  const root=document.querySelector('#modalRoot'), bills=JSON.parse(localStorage.getItem('mcf-bills')||'[]');
  root.innerHTML=`<div class="modal-backdrop" id="manageBackdrop"><section class="account-modal manage-page">
    <button class="modal-close" id="closeManage">×</button><span class="modal-kicker">GERENCIAMENTO</span><h2>Editar minhas contas</h2><p>Selecione uma conta para alterar ou excluir.</p>
    ${bills.length?bills.map(b=>`<div class="manage-bill-row"><div><strong>${escapeHtml(b.name)}</strong><small>${formatMoney(b.totalAmount)} · Vence em ${new Date(b.dueDate+'T12:00:00').toLocaleDateString('pt-BR')}</small></div><button data-edit-bill="${b.id}">Editar</button><button class="delete-bill" data-delete-bill="${b.id}">Excluir</button></div>`).join(''):'<p class="empty-bills">Nenhuma conta cadastrada.</p>'}
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeManage').addEventListener('click',close);
  document.querySelector('#manageBackdrop').addEventListener('click',e=>{if(e.target.id==='manageBackdrop')close();});
  root.querySelectorAll('[data-edit-bill]').forEach(btn=>btn.addEventListener('click',()=>showEditBill(btn.dataset.editBill)));
  root.querySelectorAll('[data-delete-bill]').forEach(btn=>btn.addEventListener('click',async()=>{
    if(!await appConfirm('Tem certeza que deseja excluir esta conta e todo o histórico de pagamentos?','Excluir conta'))return;
    deleteBillRecord(btn.dataset.deleteBill).then(showManageBills);
  }));
}
function showEditBill(id){
  const root=document.querySelector('#modalRoot'), bills=JSON.parse(localStorage.getItem('mcf-bills')||'[]'), bill=bills.find(b=>b.id===id);
  if(!bill)return;
  const hasPayments=Array.isArray(bill.schedule)&&bill.schedule.some(s=>Number(s.paidAmount)>0);
  root.innerHTML=`<div class="modal-backdrop" id="editBackdrop"><section class="account-modal">
    <button class="modal-close" id="closeEdit">×</button><span class="modal-kicker">${bill.isLoan?'CONTROLE DE EMPRÉSTIMOS':'EDITAR CONTA A PAGAR'}</span><h2>${bill.isLoan?'Editar empréstimo':'Editar débito'}</h2>
    <form id="editBillForm">
      <label>Nome da conta<input name="name" value="${escapeAttr(bill.name)}" required maxlength="100"></label>
      <label>Data de vencimento<input name="dueDate" type="date" value="${escapeAttr(bill.dueDate)}" required></label>
      ${bill.isLoan ? '<label class="clt-loan-switch-row" for="editIsCltLoan"><span class="clt-loan-switch-copy"><strong>Empréstimo CLT</strong><small>Não incluir este empréstimo nos gastos do mês</small></span><input type="checkbox" role="switch" name="isCltLoan" id="editIsCltLoan" class="clt-loan-switch" '+(bill.isCltLoan?'checked':'')+'><span class="clt-loan-switch-track" aria-hidden="true"><i></i></span></label>' : ''}
      <label>Valor total (R$)<input name="amount" type="number" min="0.01" step="0.01" value="${Number(bill.totalAmount)}" ${hasPayments?'disabled':''} required></label>
      ${hasPayments?'<small class="field-hint">O valor total não pode ser alterado porque já existem pagamentos registrados.</small>':''}
      <label>Identificação para pagamento<select name="paymentType"><option value="pix" ${bill.paymentType==='pix'?'selected':''}>Chave Pix</option><option value="barcode" ${bill.paymentType==='barcode'?'selected':''}>Código de barras</option><option value="none" ${bill.paymentType==='none'?'selected':''}>Não informar agora</option></select></label>
      <label>Chave Pix ou código<input name="paymentValue" value="${escapeAttr(bill.paymentValue||'')}" placeholder="Informação de pagamento"></label>
      <button class="primary-button submit-button" type="submit">Salvar alterações <span>↗</span></button>
    </form>
  </section></div>`;
  const close=()=>showManageBills();
  document.querySelector('#closeEdit').addEventListener('click',close);
  document.querySelector('#editBackdrop').addEventListener('click',e=>{if(e.target.id==='editBackdrop')close();});
  document.querySelector('#editBillForm').addEventListener('submit',e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget);
    bill.name=String(fd.get('name')).trim();bill.dueDate=String(fd.get('dueDate'));
    if(bill.isLoan)bill.isCltLoan=fd.get('isCltLoan')==='on';
    bill.paymentType=String(fd.get('paymentType'));bill.paymentValue=String(fd.get('paymentValue')||'').trim();
    if(!hasPayments){bill.totalAmount=Number(fd.get('amount'));bill.installmentAmount=Number((bill.totalAmount/(Number(bill.installments)||1)).toFixed(2));}
    persistBills(bills);showManageBills();
  });
}
function showRegistrationChoice(){
  const root=document.querySelector('#modalRoot');
  root.innerHTML=`<div class="modal-backdrop" id="registrationChoiceBackdrop"><section class="account-modal registration-choice-modal">
    <button class="modal-close" id="closeRegistrationChoice" aria-label="Fechar">×</button>
    <span class="modal-kicker">NOVO LANÇAMENTO</span>
    <h2>O que você deseja registrar?</h2>
    <p>Escolha o tipo de compromisso financeiro para abrir o formulário correto.</p>
    <button class="menu-option registration-choice-option debit-choice" id="chooseDebit" aria-label="Registrar débito">
      <span class="menu-option-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M6 3.75h9.5L19 7.3v12.95H6a2 2 0 0 1-2-2V5.75a2 2 0 0 1 2-2Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M15 3.9v4h4M8 12h8M8 15.5h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></span>
      <span class="registration-choice-copy"><strong>Registrar débito</strong><small>Contas fixas, despesas do mês e compras parceladas</small></span><span class="registration-choice-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="m9 5 7 7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
    </button>
    <button class="menu-option registration-choice-option loan-choice" id="chooseLoan" aria-label="Registrar empréstimo">
      <span class="menu-option-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M3.5 9.5h17M5.5 9.5v9m4-9v9m5-9v9m4-9v9M3 20.5h18M12 3l9 5H3l9-5Z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      <span class="registration-choice-copy"><strong>Registrar empréstimo</strong><small>Valor contratado, parcelas, pagamentos e saldo devedor</small></span><span class="registration-choice-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="m9 5 7 7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
    </button>
    <button class="menu-option registration-choice-option daily-expense-choice" id="chooseDailyExpense" aria-label="Registrar gastos diários">
      <span class="menu-option-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M4 7.5h16M6.5 4.5h11A2.5 2.5 0 0 1 20 7v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2.5 2.5 0 0 1 2.5-2.5Z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M8 11h8M8 14.5h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></span>
      <span class="registration-choice-copy"><strong>Registrar gastos diários</strong><small>Padaria, mercado, depósitos e pequenas despesas</small></span><span class="registration-choice-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="m9 5 7 7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
    </button>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeRegistrationChoice').addEventListener('click',close);
  document.querySelector('#registrationChoiceBackdrop').addEventListener('click',e=>{if(e.target.id==='registrationChoiceBackdrop')close();});
  document.querySelector('#chooseDebit').addEventListener('click',()=>showNewBillModal('bill'));
  document.querySelector('#chooseLoan').addEventListener('click',()=>showNewBillModal('loan'));
  document.querySelector('#chooseDailyExpense').addEventListener('click',showDailyExpenseModal);
}
function localDateValue(date=new Date()){
  const y=date.getFullYear(),m=String(date.getMonth()+1).padStart(2,'0'),d=String(date.getDate()).padStart(2,'0');
  return y+'-'+m+'-'+d;
}
async function persistDailyExpenses(expenses){
  localStorage.setItem('mcf-daily-expenses',JSON.stringify(expenses));
  if(!supabase)return;
  try{
    const {data:{user}}=await supabase.auth.getUser();
    if(!user)return;
    const rows=expenses.map(item=>({user_id:user.id,bill_id:'daily-'+String(item.id),bill_data:{...item,isDailyExpense:true},updated_at:new Date().toISOString()}));
    if(rows.length){const {error}=await supabase.from('mcf_bills').upsert(rows,{onConflict:'user_id,bill_id'});if(error)throw error;}
  }catch(error){console.warn('Falha ao sincronizar gastos diários:',error.message);}
}
function showDailyExpenseModal(){
  const root=document.querySelector('#modalRoot'),today=localDateValue();
  root.innerHTML=`<div class="modal-backdrop" id="dailyExpenseBackdrop"><section class="account-modal daily-expense-modal">
    <button class="modal-close" id="closeDailyExpense" aria-label="Fechar">×</button>
    <span class="modal-kicker">CONTROLE DO DIA A DIA</span><h2>Registrar gasto diário</h2>
    <p>Registre cada compra ou despesa e classifique para acompanhar melhor seu dinheiro.</p>
    <form id="dailyExpenseForm">
      <label>Nome do item ou gasto<input name="name" placeholder="Ex.: Padaria, pão, depósito, sabonete..." maxlength="100" required></label>
      <div class="daily-category-field"><span class="daily-category-title">Onde esse dinheiro foi gasto?</span>
        <div class="daily-category-grid">
          <label class="daily-category-option"><input type="radio" name="category" value="casa" required>${financeTypeIcon("casa","daily-category-icon")}<strong>Casa</strong></label>
          <label class="daily-category-option"><input type="radio" name="category" value="pessoal">${financeTypeIcon("pessoal","daily-category-icon")}<strong>Pessoal</strong></label>
          <label class="daily-category-option"><input type="radio" name="category" value="lazer">${financeTypeIcon("lazer","daily-category-icon")}<strong>Lazer</strong></label>
          <label class="daily-category-option"><input type="radio" name="category" value="investimento">${financeTypeIcon("investment","daily-category-icon")}<strong>Investimento</strong></label>
          <label class="daily-category-option"><input type="radio" name="category" value="besteiras">${financeTypeIcon("besteiras","daily-category-icon")}<strong>Besteiras</strong></label>
        </div><small class="field-hint">Escolha uma categoria para organizar o lançamento.</small>
      </div>
      <div class="daily-expense-fields">
        <label>Valor gasto (R$)<input name="amount" type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="0,00" required></label>
        <label>Data do gasto<input name="date" type="date" value="${today}" required></label>
      </div>
      <button class="primary-button submit-button" type="submit">Salvar gasto <span>↗</span></button>
    </form>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeDailyExpense').addEventListener('click',close);
  document.querySelector('#dailyExpenseBackdrop').addEventListener('click',e=>{if(e.target.id==='dailyExpenseBackdrop')close();});
  document.querySelectorAll('.daily-category-option input').forEach(input=>input.addEventListener('change',()=>{
    document.querySelectorAll('.daily-category-option').forEach(option=>option.classList.toggle('selected',option.querySelector('input').checked));
  }));
  document.querySelector('#dailyExpenseForm').addEventListener('submit',async e=>{
    e.preventDefault();
    const fd=new FormData(e.currentTarget),expenses=JSON.parse(localStorage.getItem('mcf-daily-expenses')||'[]');
    expenses.unshift({id:crypto.randomUUID(),name:String(fd.get('name')).trim(),category:String(fd.get('category')),amount:Number(fd.get('amount')),date:String(fd.get('date')),createdAt:new Date().toISOString(),isDailyExpense:true});
    await persistDailyExpenses(expenses);showDailyExpensesPage();
  });
}
function showDailyExpensesPage(){
  const root=document.querySelector('#modalRoot'),expenses=JSON.parse(localStorage.getItem('mcf-daily-expenses')||'[]');
  const now=new Date(),month=now.getMonth(),year=now.getFullYear();
  const current=expenses.filter(item=>{const d=new Date(item.date+'T12:00:00');return d.getMonth()===month&&d.getFullYear()===year;});
  const total=current.reduce((sum,item)=>sum+Number(item.amount||0),0);
  const labels={casa:'Casa',pessoal:'Pessoal',lazer:'Lazer',investimento:'Investimento',besteiras:'Besteiras'};
  const icons={casa:financeTypeIcon('casa','daily-expense-row-icon'),pessoal:financeTypeIcon('pessoal','daily-expense-row-icon'),lazer:financeTypeIcon('lazer','daily-expense-row-icon'),investimento:financeTypeIcon('investment','daily-expense-row-icon'),besteiras:financeTypeIcon('besteiras','daily-expense-row-icon')};
  const categoryTotals=Object.entries(labels).map(([key,label])=>({key,label,total:current.filter(item=>item.category===key).reduce((sum,item)=>sum+Number(item.amount||0),0)})).filter(item=>item.total>0).sort((a,b)=>b.total-a.total);
  const categorySummary=categoryTotals.length?'<div class="daily-category-summary-heading"><h3>Onde você mais gastou</h3><small>Distribuição deste mês</small></div><div class="daily-category-summary">'+categoryTotals.map(item=>'<div class="daily-category-summary-row"><span>'+escapeHtml(item.label)+'</span><strong>'+formatMoney(item.total)+'</strong><i style="width:'+Math.max(4,total>0?item.total/total*100:0)+'%"></i></div>').join('')+'</div>':'';
  const rows=expenses.map(item=>'<article class="daily-expense-row">'+(icons[item.category]||financeTypeIcon('bill','daily-expense-row-icon'))+'<div class="daily-expense-row-copy"><strong>'+escapeHtml(item.name)+'</strong><small>'+(labels[item.category]||'Sem categoria')+' · '+new Date(item.date+'T12:00:00').toLocaleDateString('pt-BR')+'</small></div><strong class="daily-expense-row-value">'+formatMoney(item.amount)+'</strong></article>').join('');
  root.innerHTML='<div class="modal-backdrop page-backdrop" id="dailyExpensesPageBackdrop"><section class="account-modal daily-expenses-page">'+
    '<button class="modal-close" id="closeDailyExpensesPage" aria-label="Fechar">×</button>'+
    '<span class="modal-kicker">CONTROLE DO DIA A DIA</span><h2>Gastos diários</h2><p>Acompanhe suas compras e despesas por categoria.</p>'+
    '<div class="daily-expenses-total"><small>TOTAL DESTE MÊS</small><strong>'+formatMoney(total)+'</strong><span>'+current.length+' lançamento(s) no mês</span></div>'+categorySummary+
    '<div class="daily-expenses-list-heading"><h3>Lançamentos recentes</h3><span>'+expenses.length+' registro(s)</span></div>'+
    '<div class="daily-expenses-list">'+(rows||'<p class="empty-bills">Nenhum gasto diário registrado ainda.</p>')+'</div>'+
    '<button class="primary-button submit-button" id="addAnotherDailyExpense">＋ Registrar outro gasto</button>'+
  '</section></div>';
  const close=()=>root.innerHTML='';
  document.querySelector('#closeDailyExpensesPage').addEventListener('click',close);
  document.querySelector('#dailyExpensesPageBackdrop').addEventListener('click',e=>{if(e.target.id==='dailyExpensesPageBackdrop')close();});
  document.querySelector('#addAnotherDailyExpense').addEventListener('click',showDailyExpenseModal);
}

function showNewBillModal(mode='bill'){
  const root=document.querySelector('#modalRoot');
  const isLoanMode=mode==='loan';
  root.innerHTML=`<div class="modal-backdrop" id="modalBackdrop"><section class="account-modal">
    <button class="modal-close" id="closeModal">×</button><span class="modal-kicker">${isLoanMode?'CONTROLE DE EMPRÉSTIMOS':'CONTAS A PAGAR'}</span><h2>${isLoanMode?'Registrar empréstimo':'Registrar débito'}</h2><p>${isLoanMode?'Cadastre um empréstimo, acompanhe as parcelas mensais e controle quanto falta quitar.':'Cadastre uma despesa ou compromisso financeiro e acompanhe seus vencimentos.'}</p>
    <form id="billForm">
      <label>${isLoanMode?'Nome do empréstimo':'Nome da conta a pagar'}<input name="name" placeholder="${isLoanMode?'Ex.: Empréstimo pessoal, veículo':'Ex.: Aluguel, Internet, Energia'}" required maxlength="100"></label>
      ${isLoanMode?`<label class="clt-loan-switch-row" for="isCltLoan"><span class="clt-loan-switch-copy"><strong>Empréstimo CLT</strong><small>Não incluir este empréstimo nos gastos do mês</small></span><input type="checkbox" role="switch" name="isCltLoan" id="isCltLoan" class="clt-loan-switch"><span class="clt-loan-switch-track" aria-hidden="true"><i></i></span></label>`:''}
      <label>${isLoanMode?'Vencimento da primeira parcela':'Data de vencimento'}<input name="dueDate" type="date" required></label>
      <div class="bill-kind-selector">
        <span class="bill-kind-title">Tipo de conta</span>
        <div class="bill-kind-choice-row">
          <button type="button" class="bill-kind-choice" data-bill-kind="fixed" aria-pressed="false"><strong>Conta fixa</strong><small>Despesa recorrente ou compromisso fixo</small></button>
          <button type="button" class="bill-kind-choice" data-bill-kind="installment" aria-pressed="false"><strong>Conta parcelada</strong><small>Compra ou dívida dividida em parcelas</small></button>
        </div>
        <small class="bill-kind-feedback" id="billKindFeedback">Sem selecionar uma opção, a conta será lançada uma única vez na data informada.</small>
      </div>
      <div id="installmentCountWrap" class="installment-count-wrap" hidden>
        <label>Quantidade de parcelas<input name="installments" id="installmentsInput" type="number" min="2" max="120" value="2"></label>
      </div>
      <label>${isLoanMode?'Valor total do empréstimo (R$)':'Valor total da conta (R$)'}<input name="amount" type="number" min="0.01" step="0.01" placeholder="0,00" required><small class="field-hint" id="amountHint">Informe o valor total da despesa.</small></label>
      <label>Forma de identificação para pagamento<select name="paymentType" id="paymentType"><option value="pix">Chave Pix</option><option value="barcode">Código de barras</option><option value="none">Não informar agora</option></select></label>
      <label id="paymentValueLabel">Chave Pix<input name="paymentValue" id="paymentValue" placeholder="Digite a chave Pix"></label>
      <button class="primary-button submit-button" type="submit">Salvar conta <span>↗</span></button>
    </form>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeModal').addEventListener('click',close);
  document.querySelector('#modalBackdrop').addEventListener('click',e=>{if(e.target.id==='modalBackdrop')close();});
  const kindButtons=[...document.querySelectorAll('[data-bill-kind]')];
  const installmentWrap=document.querySelector('#installmentCountWrap');
  const installmentInput=document.querySelector('#installmentsInput');
  const amountHint=document.querySelector('#amountHint');
  const kindFeedback=document.querySelector('#billKindFeedback');
  let selectedKind='';
  const selectKind=kind=>{
    selectedKind=kind;
    kindButtons.forEach(button=>{
      const active=button.dataset.billKind===kind;
      button.classList.toggle('selected',active);
      button.setAttribute('aria-pressed',String(active));
    });
    const isInstallment=kind==='installment';
    installmentWrap.hidden=!isInstallment;
    installmentInput.required=isInstallment;
    amountHint.textContent=isInstallment?'O valor total será dividido pela quantidade de parcelas.':'Informe o valor total da despesa.';
    kindFeedback.textContent=isInstallment?'Informe em quantas parcelas a conta foi dividida.':kind==='fixed'?'Conta fixa selecionada: será repetida todos os meses até ser desativada.':'Sem seleção: conta única, válida somente para a data informada.';
  };
  kindButtons.forEach(button=>button.addEventListener('click',()=>selectKind(button.dataset.billKind)));
  document.querySelector('#paymentType').addEventListener('change',e=>{
    const type=e.target.value, label=document.querySelector('#paymentValueLabel'), input=document.querySelector('#paymentValue');
    label.firstChild.textContent=type==='barcode'?'Código de barras':type==='pix'?'Chave Pix':'Informação de pagamento';
    input.placeholder=type==='barcode'?'Digite ou cole o código de barras':type==='pix'?'Digite a chave Pix':'Opcional';
    input.disabled=type==='none';input.required=type!=='none';
  });
  document.querySelector('#billForm').addEventListener('submit',e=>{
    e.preventDefault();
    const fd=new FormData(e.currentTarget), bills=JSON.parse(localStorage.getItem('mcf-bills')||'[]');
    const isFixed=selectedKind==='fixed';
    const isInstallment=selectedKind==='installment';
    const count=isInstallment?Number(fd.get('installments')):1;
    const total=Number(fd.get('amount')), each=Math.floor((total/count)*100)/100, remainder=Number((total-each*count).toFixed(2));
    if(isInstallment&&(!Number.isInteger(count)||count<2||count>120)){appAlert('Informe uma quantidade de parcelas entre 2 e 120.');return;}
    const due=String(fd.get('dueDate'));
    const schedule=Array.from({length:count},(_,i)=>({number:i+1,dueDate:addMonths(due,i),amount:Number((each+(i===count-1?remainder:0)).toFixed(2)),paidAmount:0,status:'pending',payments:[]}));
    bills.push({id:crypto.randomUUID(),name:String(fd.get('name')).trim(),dueDate:due,installments:count,isFixed,isInstallment,isRecurring:isFixed&&!isLoanMode,isActive:true,isLoan:isLoanMode,isCltLoan:isLoanMode&&fd.get('isCltLoan')==='on',totalAmount:total,installmentAmount:each,schedule,paymentType:String(fd.get('paymentType')),paymentValue:String(fd.get('paymentValue')||'').trim(),createdAt:new Date().toISOString()});
    persistBills(bills);
    root.innerHTML='';
    if(isLoanMode)showLoansPage();
    else appAlert('Débito registrado com sucesso!');
  });
}

function addMonths(dateString, months){
  const d=new Date(dateString+'T12:00:00'); const day=d.getDate();
  d.setDate(1); d.setMonth(d.getMonth()+months);
  const last=new Date(d.getFullYear(),d.getMonth()+1,0).getDate();
  d.setDate(Math.min(day,last)); return d.toISOString().slice(0,10);
}
function ensureSchedule(b){
  if(!Array.isArray(b.schedule)){
    const count=Math.max(1,Number(b.installments)||1), total=Number(b.totalAmount)||0;
    const each=Math.floor((total/count)*100)/100, rem=Number((total-each*count).toFixed(2));
    b.schedule=Array.from({length:count},(_,i)=>({number:i+1,dueDate:addMonths(b.dueDate,i),amount:Number((each+(i===count-1?rem:0)).toFixed(2)),paidAmount:0,status:'pending',payments:[]}));
  }
  if(b.isFixed&&!b.isLoan&&b.isRecurring!==false&&b.isActive!==false){
    const schedule=b.schedule, today=new Date();
    const monthEnd=new Date(today.getFullYear(),today.getMonth()+1,0,23,59,59);
    let last=schedule.slice().sort((a,c)=>String(a.dueDate).localeCompare(String(c.dueDate))).at(-1);
    if(last){
      let nextDate=addMonths(last.dueDate,1);
      while(new Date(nextDate+'T12:00:00')<=monthEnd){
        const resumeDate=b.recurrenceResumeFrom?new Date(b.recurrenceResumeFrom+'T00:00:00'):null;
        if((!resumeDate||new Date(nextDate+'T12:00:00')>=resumeDate)&&!schedule.some(item=>String(item.dueDate)===nextDate)){
          const amount=Number(b.installmentAmount||b.totalAmount||0);
          schedule.push({number:schedule.length+1,dueDate:nextDate,amount,paidAmount:0,status:'pending',payments:[]});
        }
        last={dueDate:nextDate};
        nextDate=addMonths(last.dueDate,1);
      }
    }
  }
  return b.schedule;
}
function showBillDetails(id){
  const root=document.querySelector('#modalRoot');
  const bills=JSON.parse(localStorage.getItem('mcf-bills')||'[]');
  const bill=bills.find(b=>String(b.id)===String(id));
  if(!bill)return;
  const schedule=ensureSchedule(bill);
  const paid=schedule.filter(s=>Number(s.paidAmount||0)>=Number(s.amount||0)-0.009);
  const pending=schedule.filter(s=>Number(s.paidAmount||0)<Number(s.amount||0)-0.009);
  const paidTotal=Number(schedule.reduce((sum,s)=>sum+Number(s.paidAmount||0),0).toFixed(2));
  const remaining=Number(schedule.reduce((sum,s)=>sum+Math.max(0,Number(s.amount||0)-Number(s.paidAmount||0)),0).toFixed(2));
  const total=Number(schedule.reduce((sum,s)=>sum+Number(s.amount||0),0).toFixed(2));
  const current=pending[0]||null;
  const percent=total>0?Math.min(100,paidTotal/total*100):0;
  const rows=schedule.map((inst,index)=>{
    const due=new Date(inst.dueDate+'T12:00:00').toLocaleDateString('pt-BR');
    const isPaid=Number(inst.paidAmount||0)>=Number(inst.amount||0)-0.009;
    const isPartial=Number(inst.paidAmount||0)>0&&!isPaid;
    const status=isPaid?'<span class="installment-status paid">Paga</span>':isPartial?'<span class="installment-status partial">Parcial</span>':'<span class="installment-status pending">Pendente</span>';
    const rest=Math.max(0,Number(inst.amount||0)-Number(inst.paidAmount||0));
    return `<article class="detail-installment-row"><div class="detail-installment-main"><strong>Parcela ${String(inst.number||index+1).padStart(2,'0')}/${schedule.length}</strong><small>Vencimento: ${due}</small>${isPartial?`<small>Pago: ${formatMoney(inst.paidAmount)} · Falta: ${formatMoney(rest)}</small>`:''}</div><div class="detail-installment-side"><strong>${formatMoney(inst.amount)}</strong>${status}${!isPaid?`<button class="detail-pay-button" data-detail-pay="${index}">${isPartial?'Quitar parcela':'Marcar como paga'}</button>`:''}</div></article>`;
  }).join('');
  root.innerHTML=`<div class="modal-backdrop page-backdrop" id="billDetailsBackdrop"><section class="account-modal bill-details-page">
    <button class="modal-close" id="closeBillDetails" aria-label="Fechar">×</button>
    <span class="modal-kicker">${bill.isLoan?'DETALHES DO EMPRÉSTIMO':'DETALHES DA CONTA'}</span><h2>${escapeHtml(bill.name)}</h2>
    <div class="bill-report-actions"><button type="button" id="shareBillReport" class="bill-report-main-button">↗ Compartilhar relatório</button><div class="bill-report-format-picker" id="billReportFormatPicker" hidden><button type="button" data-bill-report-format="pdf">📄 Compartilhar PDF</button><button type="button" data-bill-report-format="jpeg">🖼️ Compartilhar JPEG</button></div></div>
    <div class="detail-balance-card"><small>SALDO DEVEDOR</small><strong>${formatMoney(remaining)}</strong><span>${bill.isLoan?(bill.isFixed?'Pagamento mensal fixo':'Empréstimo parcelado'):bill.isFixed?'Conta fixa':bill.isInstallment?'Conta parcelada':'Conta comum'} · Vencimento ${new Date(bill.dueDate+'T12:00:00').toLocaleDateString('pt-BR')}</span></div>
    <div class="detail-stats-grid">
      <div><small>Parcelas pagas</small><strong>${paid.length}</strong></div>
      <div><small>Parcelas restantes</small><strong>${pending.length}</strong></div>
      <div><small>Valor já pago</small><strong>${formatMoney(paidTotal)}</strong></div>
      <div><small>Valor total</small><strong>${formatMoney(total)}</strong></div>
    </div>
    <div class="detail-progress"><div class="detail-progress-heading"><strong>Progresso do pagamento</strong><b>${percent.toFixed(1).replace('.',',')}%</b></div><div class="detail-progress-track"><i style="width:${percent}%"></i></div><small>${paid.length} de ${schedule.length} parcelas quitadas</small></div>
    <div class="detail-current-installment">${current?`<span>PARCELA ATUAL</span><strong>${String(current.number||1).padStart(2,'0')} de ${schedule.length}</strong><small>Próximo vencimento: ${new Date(current.dueDate+'T12:00:00').toLocaleDateString('pt-BR')} · ${formatMoney(Math.max(0,Number(current.amount||0)-Number(current.paidAmount||0)))}</small>`:'<span>CONTA QUITADA</span><strong>Todas as parcelas foram pagas</strong>'}</div>
    ${bill.isFixed&&!bill.isLoan?`<div class="recurring-account-control"><div><strong>${bill.isActive===false?'Conta fixa desativada':'Conta fixa ativa'}</strong><small>${bill.isActive===false?'Os próximos meses não serão lançados.':'Esta conta se repete mensalmente até você desativá-la.'}</small></div><button type="button" id="toggleRecurringBill" class="${bill.isActive===false?'recurring-reactivate':'recurring-deactivate'}">${bill.isActive===false?'Reativar conta fixa':'Desativar conta fixa'}</button></div>`:''}
    <div class="detail-history-heading"><h3>Histórico de parcelas</h3><small>${schedule.length} lançamentos</small></div>
    <div class="detail-installment-list">${rows}</div>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeBillDetails').addEventListener('click',close);
  const reportPicker=root.querySelector('#billReportFormatPicker');
  root.querySelector('#shareBillReport').addEventListener('click',()=>{reportPicker.hidden=!reportPicker.hidden;});
  reportPicker.querySelectorAll('[data-bill-report-format]').forEach(button=>button.addEventListener('click',()=>shareBillReport(bill,schedule,button.dataset.billReportFormat)));
  document.querySelector('#billDetailsBackdrop').addEventListener('click',e=>{if(e.target.id==='billDetailsBackdrop')close();});
  const recurringToggle=root.querySelector('#toggleRecurringBill');
  if(recurringToggle)recurringToggle.addEventListener('click',async()=>{
    const nextActive=bill.isActive===false;
    if(!nextActive&&!await appConfirm('Desativar esta conta fixa? Os lançamentos futuros deixarão de ser gerados. O histórico e os pagamentos anteriores serão mantidos.','Desativar conta fixa'))return;
    const latest=JSON.parse(localStorage.getItem('mcf-bills')||'[]');
    const target=latest.find(item=>String(item.id)===String(bill.id));
    if(!target)return;
    target.schedule=schedule;
    target.isActive=nextActive;
    target.isRecurring=true;
    if(nextActive){
      const now=new Date();
      target.recurrenceResumeFrom=new Date(now.getFullYear(),now.getMonth()+1,1).toISOString().slice(0,10);
    }else{
      target.recurrencePausedAt=new Date().toISOString();
    }
    persistBills(latest);
    showBillDetails(bill.id);
  });
  root.querySelectorAll('[data-detail-pay]').forEach(button=>button.addEventListener('click',()=>{
    updateInstallmentPayment(bill.id,Number(button.dataset.detailPay),'full');
    showBillDetails(bill.id);
  }));
}


async async function shareBillReport(bill,schedule,format){
  const button=document.querySelector('[data-bill-report-format="'+format+'"]');
  if(button){button.disabled=true;button.textContent='Preparando relatório…';}
  try{
    const canvas=buildBillReportCanvas(bill,schedule);
    const jpegBlob=await new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('Não foi possível gerar a imagem.')),'image/jpeg',0.94));
    const fileName=('relatorio-'+String(bill.name||'conta').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')+'-'+new Date().toISOString().slice(0,10));
    const blob=format==='pdf'?await makeImagePdf(jpegBlob,canvas.width,canvas.height):jpegBlob;
    const mime=format==='pdf'?'application/pdf':'image/jpeg';
    const extension=format==='pdf'?'pdf':'jpg';
    const file=new File([blob],fileName+'.'+extension,{type:mime});
    if(navigator.share&&navigator.canShare&&navigator.canShare({files:[file]})){
      await navigator.share({files:[file],title:'Relatório · '+bill.name,text:'Relatório completo da conta '+bill.name});
    }else{
      const url=URL.createObjectURL(blob),link=document.createElement('a');
      link.href=url;link.download=fileName+'.'+extension;document.body.appendChild(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),15000);
      if(navigator.share) await navigator.share({title:'Relatório · '+bill.name,text:'Arquivo gerado: '+fileName+'.'+extension});
    }
  }catch(error){
    if(error?.name!=='AbortError')await appAlert('Não foi possível gerar ou compartilhar o relatório. Tente novamente.','Erro ao compartilhar');
  }finally{
    if(button){button.disabled=false;button.textContent=format==='pdf'?'📄 Compartilhar PDF':'🖼️ Compartilhar JPEG';}
  }
}

function buildBillReportCanvas(bill,schedule){
  const width=1440,margin=88,rowHeight=112,historyTop=1080;
  const height=historyTop+Math.max(1,schedule.length)*rowHeight+180;
  const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext('2d');
  const orange='#ff7a35',orangeDeep='#e95d22',navy='#111827',navy2='#1e293b',dark='#202938',muted='#7b8797',line='#e6eaf0',green='#0d9872',soft='#f5f7fb',white='#ffffff';
  const money=v=>formatMoney(Number(v)||0);
  const paid=schedule.filter(s=>Number(s.paidAmount||0)>=Number(s.amount||0)-0.009);
  const pending=schedule.filter(s=>Number(s.paidAmount||0)<Number(s.amount||0)-0.009);
  const paidTotal=schedule.reduce((sum,s)=>sum+Math.min(Number(s.amount||0),Number(s.paidAmount||0)),0);
  const remaining=schedule.reduce((sum,s)=>sum+Math.max(0,Number(s.amount||0)-Number(s.paidAmount||0)),0);
  const total=schedule.reduce((sum,s)=>sum+Number(s.amount||0),0);
  const percent=total?Math.min(100,paidTotal/total*100):0;
  const current=pending[0]||null;
  const date=d=>d?new Date(d+'T12:00:00').toLocaleDateString('pt-BR'):'—';
  const rounded=(x,y,w,h,r,fill,stroke)=>{ctx.beginPath();ctx.roundRect(x,y,w,h,r);ctx.fillStyle=fill;ctx.fill();if(stroke){ctx.strokeStyle=stroke;ctx.lineWidth=2;ctx.stroke();}};
  const txt=(value,x,y,size=28,color=dark,weight=500)=>{ctx.fillStyle=color;ctx.font=weight+' '+size+'px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif';ctx.fillText(String(value),x,y);};
  const right=(value,x,y,size=28,color=dark,weight=600)=>{ctx.fillStyle=color;ctx.font=weight+' '+size+'px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif';ctx.textAlign='right';ctx.fillText(String(value),x,y);ctx.textAlign='left';};
  const pill=(label,x,y,w,color,bg)=>{rounded(x,y,w,42,21,bg);ctx.font='700 17px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif';ctx.fillStyle=color;ctx.textAlign='center';ctx.fillText(label,x+w/2,y+27);ctx.textAlign='left';};
  const gradient=(x,y,w,h,a,b)=>{const g=ctx.createLinearGradient(x,y,x+w,y+h);g.addColorStop(0,a);g.addColorStop(1,b);return g;};
  ctx.fillStyle='#f3f5f9';ctx.fillRect(0,0,width,height);
  // Premium dark cover with subtle futuristic glow and fine grid.
  ctx.fillStyle=gradient(0,0,width,510,'#101827','#25334a');ctx.fillRect(0,0,width,510);
  const glow=ctx.createRadialGradient(1180,55,10,1180,55,570);glow.addColorStop(0,'rgba(255,122,53,.28)');glow.addColorStop(1,'rgba(255,122,53,0)');
  ctx.fillStyle=glow;ctx.fillRect(620,0,820,510);
  ctx.save();ctx.globalAlpha=.12;ctx.strokeStyle='#cbd5e1';ctx.lineWidth=1;
  for(let x=0;x<=width;x+=48){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,510);ctx.stroke();}
  for(let y=0;y<=510;y+=48){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(width,y);ctx.stroke();}
  ctx.restore();
  rounded(margin,56,58,58,18,orange);
  txt('M',margin+17,96,34,white,850);
  txt('MEU CONTROLE & FINANÇAS',margin+82,83,25,white,800);
  txt('VISÃO FINANCEIRA  /  RELATÓRIO DETALHADO',margin+82,116,16,'#b8c3d2',600);
  pill(bill.isLoan?'EMPRÉSTIMO':'CONTA',width-margin-190,67,190,'#ffd5bf','rgba(255,255,255,.12)');
  txt('RELATÓRIO FINANCEIRO',margin,220,22,'#ffb184',800);
  const title=String(bill.name||'Conta');
  ctx.font='750 62px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif';
  const titleWidth=width-margin*2;
  if(ctx.measureText(title).width>titleWidth){ctx.font='750 48px -apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif';}
  txt(title,margin,294,ctx.font.includes('48px')?48:62,white,750);
  txt('Acompanhamento de pagamentos e saldo em aberto',margin,342,23,'#c3ccda',500);
  txt('Gerado em '+new Date().toLocaleString('pt-BR'),margin,405,19,'#aab6c6',500);
  rounded(margin,455,width-margin*2,260,30,'#ffffff');
  txt('SALDO DEVEDOR',margin+42,518,19,orangeDeep,850);
  txt(money(remaining),margin+42,610,78,navy,800);
  txt((bill.isLoan?'Empréstimo':bill.isFixed?'Conta fixa':bill.isInstallment?'Conta parcelada':'Conta comum')+'   •   Vencimento '+date(bill.dueDate),margin+44,662,22,muted,550);
  pill(remaining<=0?'QUITADA':'EM ABERTO',width-margin-230,500,184,remaining<=0?green:orangeDeep,remaining<=0?'#e5f7f1':'#fff0e8');
  // Summary cards.
  const cardY=760,gap=20,cardW=(width-margin*2-gap)/2,cardH=142;
  const stats=[['PARCELAS PAGAS',String(paid.length).padStart(2,'0'),'#e8f7f2',green],['PARCELAS RESTANTES',String(pending.length).padStart(2,'0'),'#fff1e9',orangeDeep],['VALOR JÁ PAGO',money(paidTotal),'#eef2ff','#5265bd'],['VALOR TOTAL',money(total),'#edf2f7',navy2]];
  stats.forEach((item,i)=>{const x=margin+(i%2)*(cardW+gap),y=cardY+Math.floor(i/2)*(cardH+18);rounded(x,y,cardW,cardH,24,white,line);rounded(x+22,y+22,8,cardH-44,4,item[2]);txt(item[0],x+52,y+48,17,muted,750);txt(item[1],x+52,y+103,36,item[3],750);});
  const progressY=cardY+cardH*2+70;
  rounded(margin,progressY,width-margin*2,188,26,white,line);
  txt('PROGRESSO DO PAGAMENTO',margin+30,progressY+48,19,muted,800);
  right(percent.toFixed(1).replace('.',',')+'%',width-margin-30,progressY+49,28,orangeDeep,800);
  rounded(margin+30,progressY+75,width-margin*2-60,20,10,'#e9edf3');
  if(percent>0)rounded(margin+30,progressY+75,(width-margin*2-60)*percent/100,20,10,gradient(margin,progressY,width,0,orange,orangeDeep));
  txt(paid.length+' de '+schedule.length+' parcelas quitadas',margin+30,progressY+143,19,muted,550);
  const currentY=progressY+218;
  rounded(margin,currentY,width-margin*2,142,26,gradient(margin,currentY,width,142,'#172235','#263750'));
  txt(current?'PRÓXIMA PARCELA':'STATUS DA CONTA',margin+32,currentY+45,18,'#ffb184',800);
  txt(current?String(current.number||1).padStart(2,'0')+' / '+schedule.length:'Conta quitada',margin+32,currentY+94,34,white,750);
  txt(current?'Vencimento '+date(current.dueDate)+'   •   '+money(Math.max(0,Number(current.amount||0)-Number(current.paidAmount||0))):'Todas as parcelas foram pagas',margin+350,currentY+88,22,'#d5deea',550);
  const listY=currentY+220;
  txt('Histórico de parcelas',margin,listY,34,navy,800);
  txt('DETALHAMENTO',margin,listY+34,16,muted,700);
  right(schedule.length+' LANÇAMENTOS',width-margin,listY,17,muted,750);
  // History table header.
  const tableY=listY+65;
  rounded(margin,tableY,width-margin*2,58,16,'#e9edf4');
  txt('PARCELA / VENCIMENTO',margin+24,tableY+37,16,'#657184',800);
  right('VALOR',width-margin-180,tableY+37,16,'#657184',800);
  right('SITUAÇÃO',width-margin-24,tableY+37,16,'#657184',800);
  schedule.forEach((inst,index)=>{
    const y=tableY+68+index*rowHeight;
    if(index%2===0)rounded(margin,y,width-margin*2,rowHeight-8,14,white);
    const isPaid=Number(inst.paidAmount||0)>=Number(inst.amount||0)-0.009;
    const partial=Number(inst.paidAmount||0)>0&&!isPaid;
    txt('Parcela '+String(inst.number||index+1).padStart(2,'0')+'/'+schedule.length,margin+24,y+39,22,dark,750);
    txt('Vencimento: '+date(inst.dueDate),margin+24,y+72,17,muted,500);
    if(partial)txt('Pago: '+money(inst.paidAmount)+'  •  Falta: '+money(Math.max(0,Number(inst.amount||0)-Number(inst.paidAmount||0))),margin+340,y+72,16,muted,500);
    right(money(inst.amount),width-margin-180,y+43,22,dark,750);
    pill(isPaid?'PAGA':partial?'PARCIAL':'PENDENTE',width-margin-160,y+17,136,isPaid?green:partial?'#a66a12':'#64748b',isPaid?'#e5f7f1':partial?'#fff5df':'#eef2f6');
    ctx.strokeStyle=line;ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(margin+20,y+rowHeight-5);ctx.lineTo(width-margin-20,y+rowHeight-5);ctx.stroke();
  });
  const footerY=height-72;
  ctx.fillStyle=gradient(0,footerY-28,width,100,'#111827','#263750');ctx.fillRect(0,footerY-28,width,height-footerY+28);
  txt('MEU CONTROLE & FINANÇAS',margin,footerY+20,18,white,750);
  right('RELATÓRIO GERADO EM '+new Date().toLocaleDateString('pt-BR'),width-margin,footerY+20,16,'#c1cbd8',550);
  return canvas;
}

async function makeImagePdf(jpegBlob,imageWidth,imageHeight){
  const jpeg=new Uint8Array(await jpegBlob.arrayBuffer());
  const pageWidth=595.28,pageHeight=pageWidth*imageHeight/imageWidth;
  const enc=value=>new TextEncoder().encode(value);
  const content='q\n'+pageWidth+' 0 0 '+pageHeight+' 0 0 cm\n/Im0 Do\nQ';
  const objects=[
    [enc('<< /Type /Catalog /Pages 2 0 R >>')],
    [enc('<< /Type /Pages /Kids [5 0 R] /Count 1 >>')],
    [enc('<< /Type /XObject /Subtype /Image /Width '+imageWidth+' /Height '+imageHeight+' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length '+jpeg.length+' >>\nstream\n'),jpeg,enc('\nendstream')],
    [enc('<< /Length '+enc(content).length+' >>\nstream\n'+content+'\nendstream')],
    [enc('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 '+pageWidth+' '+pageHeight+'] /Resources << /XObject << /Im0 3 0 R >> >> /Contents 4 0 R >>')]
  ];
  const chunks=[enc('%PDF-1.4\n')],offsets=[0];
  let byteLength=chunks[0].length;
  for(let i=0;i<objects.length;i++){
    offsets.push(byteLength);
    const head=enc((i+1)+' 0 obj\n'),tail=enc('\nendobj\n');
    chunks.push(head,...objects[i],tail);
    byteLength+=head.length+tail.length+objects[i].reduce((sum,part)=>sum+part.length,0);
  }
  const xrefOffset=byteLength;
  let xref='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  for(let i=1;i<offsets.length;i++)xref+=String(offsets[i]).padStart(10,'0')+' 00000 n \n';
  xref+='trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xrefOffset+'\n%%EOF';
  chunks.push(enc(xref));
  return new Blob(chunks,{type:'application/pdf'});
}

function showLoansPage(){
  const root=document.querySelector('#modalRoot');
  const all=JSON.parse(localStorage.getItem('mcf-bills')||'[]');
  const loans=all.filter(b=>b.isLoan);
  const now=new Date(),month=now.getMonth(),year=now.getFullYear();
  const entries=loans.flatMap(b=>ensureSchedule(b).map((inst,index)=>({bill:b,inst,index})));
  const open=entries.filter(x=>Number(x.inst.paidAmount||0)<Number(x.inst.amount||0)-0.009);
  const monthOpen=open.filter(x=>{const d=new Date(x.inst.dueDate+'T12:00:00');return d.getMonth()===month&&d.getFullYear()===year;});
  const overdue=open.filter(x=>new Date(x.inst.dueDate+'T23:59:59')<new Date(year,month,now.getDate()));
  const total=loans.reduce((s,b)=>s+Number(b.totalAmount||0),0);
  const paid=entries.reduce((s,x)=>s+Number(x.inst.paidAmount||0),0);
  const remaining=entries.reduce((s,x)=>s+Math.max(0,Number(x.inst.amount||0)-Number(x.inst.paidAmount||0)),0);
  const moneyVisible=localStorage.getItem('mcf-show-balance')!=='false';
  const fmt=v=>moneyVisible?formatMoney(v):'••••••';
  const loanCard=b=>{
    const schedule=ensureSchedule(b),loanPaid=schedule.reduce((s,x)=>s+Number(x.paidAmount||0),0);
    const loanRemaining=schedule.reduce((s,x)=>s+Math.max(0,Number(x.amount||0)-Number(x.paidAmount||0)),0);
    const next=schedule.find(x=>Number(x.paidAmount||0)<Number(x.amount||0)-0.009);
    return `<article class="loan-card" data-loan-detail="${escapeAttr(b.id)}" role="button" tabindex="0">
      ${financeTypeIcon(b,"loan-card-icon")}<div class="loan-card-main"><strong>${escapeHtml(b.name)}</strong><small>${b.isFixed?'Pagamento mensal fixo':`${Number(b.installments)||schedule.length} parcelas`} · ${next?'Próximo vencimento '+new Date(next.dueDate+'T12:00:00').toLocaleDateString('pt-BR'):'Quitado'}</small><div class="loan-card-progress"><i style="width:${schedule.reduce((s,x)=>s+Number(x.amount||0),0)>0?Math.min(100,loanPaid/schedule.reduce((s,x)=>s+Number(x.amount||0),0)*100):100}%"></i></div><small>Pago: ${fmt(loanPaid)} · Restante: ${fmt(loanRemaining)}</small></div><strong class="loan-card-balance">${fmt(loanRemaining)}</strong><span class="loan-card-chevron">›</span>
    </article>`;
  };
  root.innerHTML=`<div class="modal-backdrop page-backdrop" id="loansPageBackdrop"><section class="account-modal loans-page">
    <button class="modal-close" id="closeLoansPage" aria-label="Fechar">×</button>
    <span class="modal-kicker">CONTROLE FINANCEIRO</span><h2>Empréstimos</h2><p>Acompanhe seus empréstimos, pagamentos mensais, parcelas quitadas e saldo devedor.</p>
    <div class="loans-overview-grid"><div><small>VALOR CONTRATADO</small><strong>${fmt(total)}</strong></div><div><small>JÁ PAGO</small><strong>${fmt(paid)}</strong></div><div><small>FALTA QUITAR</small><strong>${fmt(remaining)}</strong></div></div>
    <div class="loans-section"><div class="loans-section-heading"><h3>Empréstimos cadastrados</h3><span>${loans.length} registro(s)</span></div>${loans.length?loans.map(loanCard).join(''):'<div class="empty-bills">Nenhum empréstimo cadastrado. Toque em Registrar empréstimo para começar.</div>'}</div>
    <div class="loans-section loans-month-section"><div class="loans-section-heading"><h3>Parcelas deste mês</h3><strong>${fmt(monthOpen.reduce((s,x)=>s+Math.max(0,x.inst.amount-x.inst.paidAmount),0))}</strong></div>${monthOpen.length?monthOpen.map(x=>`<div class="loan-installment-row"><span><strong>${escapeHtml(x.bill.name)} · ${x.inst.number}ª parcela</strong><small>Vencimento: ${new Date(x.inst.dueDate+'T12:00:00').toLocaleDateString('pt-BR')}</small></span><b>${fmt(Math.max(0,x.inst.amount-x.inst.paidAmount))}</b><button data-loan-paid="${escapeAttr(x.bill.id)}|${x.index}">Pagar</button></div>`).join(''):'<p class="empty-bills">Nenhuma parcela pendente neste mês.</p>'}</div>
    <div class="loans-section overdue-section"><div class="loans-section-heading"><h3>Parcelas atrasadas</h3><strong>${fmt(overdue.reduce((s,x)=>s+Math.max(0,x.inst.amount-x.inst.paidAmount),0))}</strong></div>${overdue.length?overdue.map(x=>`<div class="loan-installment-row overdue-loan-row"><span><strong>${escapeHtml(x.bill.name)} · ${x.inst.number}ª parcela</strong><small>Venceu em: ${new Date(x.inst.dueDate+'T12:00:00').toLocaleDateString('pt-BR')}</small></span><b>${fmt(Math.max(0,x.inst.amount-x.inst.paidAmount))}</b><button data-loan-paid="${escapeAttr(x.bill.id)}|${x.index}">Pagar</button></div>`).join(''):'<p class="empty-bills">Nenhum empréstimo atrasado. Tudo em dia!</p>'}</div>
    <button class="primary-button submit-button loans-add-button" id="addLoanButton">＋ Registrar empréstimo</button>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeLoansPage').addEventListener('click',close);
  document.querySelector('#loansPageBackdrop').addEventListener('click',e=>{if(e.target.id==='loansPageBackdrop')close();});
  document.querySelector('#addLoanButton').addEventListener('click',()=>showNewBillModal('loan'));
  root.querySelectorAll('[data-loan-detail]').forEach(card=>{
    const openDetail=()=>showBillDetails(card.dataset.loanDetail);
    card.addEventListener('click',openDetail);
    card.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openDetail();}});
  });
  root.querySelectorAll('[data-loan-paid]').forEach(btn=>btn.addEventListener('click',e=>{
    e.stopPropagation();const [id,index]=btn.dataset.loanPaid.split('|');
    updateInstallmentPayment(id,Number(index),'full');showLoansPage();
  }));
}


function showMonthlyBillsSummary(){
  const root=document.querySelector('#modalRoot');
  const bills=JSON.parse(localStorage.getItem('mcf-bills')||'[]');
  const dailyExpenses=JSON.parse(localStorage.getItem('mcf-daily-expenses')||'[]');
  const now=new Date(), month=now.getMonth(), year=now.getFullYear();
  const monthLabel=now.toLocaleDateString('pt-BR',{month:'long',year:'numeric'});
  const monthKey=year+'-'+String(month+1).padStart(2,'0');
  const monthItems=[];

  bills.forEach(bill=>{
    const schedule=ensureSchedule(bill);
    const installments=schedule.filter(inst=>{
      const date=new Date(String(inst.dueDate||'')+'T12:00:00');
      return !Number.isNaN(date.getTime())&&date.getMonth()===month&&date.getFullYear()===year;
    });

    if(bill.isLoan){
      if(bill.isCltLoan)return;
      const paid=installments.reduce((sum,inst)=>sum+Math.min(Number(inst.amount||0),Number(inst.paidAmount||0)),0);
      if(paid>0.009) monthItems.push({id:null,name:bill.name,amount:paid,paid,dueLabel:'Parcelas pagas no mês',kind:'Empréstimo · pagamento',type:'loan'});
      return;
    }

    if(bill.isFixed){
      const amount=Number(bill.installmentAmount||bill.totalAmount||0);
      if(amount<=0)return;
      const currentInstallment=installments[0];
      const paid=currentInstallment?Math.min(amount,Number(currentInstallment.paidAmount||0)):0;
      const dueDay=String(bill.dueDate||'').slice(8,10)||'—';
      monthItems.push({id:bill.id,bill, name:bill.name,amount,paid,dueLabel:dueDay==='—'?'Vencimento mensal':'Todo dia '+dueDay,kind:'Conta fixa',type:'bill'});
      return;
    }

    if(!installments.length)return;
    const amount=installments.reduce((sum,inst)=>sum+Number(inst.amount||0),0);
    const paid=installments.reduce((sum,inst)=>sum+Math.min(Number(inst.amount||0),Number(inst.paidAmount||0)),0);
    const dueDates=installments.map(inst=>new Date(inst.dueDate+'T12:00:00').toLocaleDateString('pt-BR')).join(', ');
    monthItems.push({id:bill.id,bill,name:bill.name,amount,paid,dueLabel:dueDates,kind:'Conta parcelada',type:'bill'});
  });

  dailyExpenses.filter(item=>String(item.date||'').slice(0,7)===monthKey).forEach(item=>{
    const categoryNames={casa:'Casa',pessoal:'Pessoal',lazer:'Lazer',investimento:'Investimento',besteiras:'Besteiras'};
    monthItems.push({id:null,name:item.name||'Gasto diário',amount:Number(item.amount||0),paid:Number(item.amount||0),dueLabel:new Date(item.date+'T12:00:00').toLocaleDateString('pt-BR'),kind:'Gasto diário · '+(categoryNames[item.category]||'Outros'),type:'daily'});
  });

  const total=monthItems.reduce((sum,item)=>sum+item.amount,0);
  const paid=monthItems.reduce((sum,item)=>sum+Math.min(item.amount,item.paid),0);
  const pending=Math.max(0,total-paid);
  const moneyVisible=localStorage.getItem('mcf-show-balance')!=='false';
  const fmt=value=>moneyVisible?formatMoney(value):'••••••';
  const rows=monthItems.sort((a,b)=>String(a.name).localeCompare(String(b.name),'pt-BR')).map(item=>{
    const remaining=Math.max(0,item.amount-item.paid);
    const status=remaining<=0.009?'<span class="monthly-bill-status paid">Pago</span>':item.paid>0?'<span class="monthly-bill-status partial">Parcial</span>':'<span class="monthly-bill-status pending">Pendente</span>';
    const icon=financeTypeIcon(item.type==='loan'?'loan':item.type==='daily'?'bill':(item.bill||'bill'),"monthly-bill-icon");
    return `<article class="monthly-bill-row" ${item.id?'data-monthly-bill="'+escapeAttr(item.id)+'"':''}>
      ${icon}
      <span class="monthly-bill-copy"><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.kind)} · ${escapeHtml(item.dueLabel)}</small>${status}</span>
      <span class="monthly-bill-values"><strong>${fmt(item.amount)}</strong><small>${remaining>0.009?'Falta: '+fmt(remaining):'Valor quitado'}</small></span>
    </article>`;
  }).join('');

  root.innerHTML=`<div class="modal-backdrop page-backdrop" id="monthlySummaryBackdrop"><section class="account-modal monthly-summary-page">
    <button class="modal-close" id="closeMonthlySummary" aria-label="Fechar">×</button>
    <span class="modal-kicker">CONTROLE FINANCEIRO · VISÃO COMPLETA</span><h2>Dívidas do mês</h2>
    <p>Todos os compromissos e gastos registrados em ${escapeHtml(monthLabel)}, incluindo contas pagas, compras e despesas do dia a dia.</p>
    <div class="monthly-summary-total"><small>TOTAL DE GASTOS E COMPROMISSOS</small><strong>${fmt(total)}</strong><span>${monthItems.length} lançamento(s) incluído(s)</span></div>
    <div class="monthly-summary-stats">
      <div><small>Já pago</small><strong>${fmt(paid)}</strong></div>
      <div><small>Pendente</small><strong>${fmt(pending)}</strong></div>
    </div>
    <div class="monthly-summary-heading"><h3>Todos os gastos deste mês</h3><span>${monthItems.length} registro(s)</span></div>
    <div class="monthly-bill-list">${rows||'<div class="empty-bills">Nenhum gasto ou compromisso registrado neste mês.</div>'}</div>
    <div class="monthly-summary-footnote">O total reúne contas fixas e parcelas com vencimento neste mês, gastos diários registrados e parcelas de empréstimos efetivamente pagas. Cada lançamento é contado uma única vez.</div>
  </section></div>`;
  const close=()=>root.innerHTML='';
  document.querySelector('#closeMonthlySummary').addEventListener('click',close);
  document.querySelector('#monthlySummaryBackdrop').addEventListener('click',event=>{if(event.target.id==='monthlySummaryBackdrop')close();});
  root.querySelectorAll('[data-monthly-bill]').forEach(row=>row.addEventListener('click',()=>showBillDetails(row.dataset.monthlyBill)));
}

function showPendingBillsPage(){
  const bills=JSON.parse(localStorage.getItem('mcf-bills')||'[]').filter(b=>!b.isLoan);
  const now=new Date(), month=now.getMonth(), year=now.getFullYear();
  const all=bills.flatMap(b=>ensureSchedule(b).map((s,i)=>({bill:b,inst:s,index:i}))).filter(x=>x.inst.status!=='paid');
  const pending=all.filter(x=>{const d=new Date(x.inst.dueDate+'T12:00:00');return d.getMonth()===month&&d.getFullYear()===year;});
  const overdue=all.filter(x=>new Date(x.inst.dueDate+'T23:59:59')<new Date(year,month,now.getDate()));
  const root=document.querySelector('#modalRoot');
  const card=x=>{const remaining=Math.max(0,Number((x.inst.amount-x.inst.paidAmount).toFixed(2)));const pix=x.bill.paymentType==='pix'&&String(x.bill.paymentValue||'').trim();return `<article class="account-row bill-installment">${financeTypeIcon(x.bill,"bank-symbol")}<span class="account-info"><strong>${escapeHtml(x.bill.name)} · ${x.inst.number}ª parcela</strong><small>Vencimento: ${new Date(x.inst.dueDate+'T12:00:00').toLocaleDateString('pt-BR')} · ${x.inst.paidAmount? 'Pago parcialmente':'Pendente'}</small><small>Restante: ${formatMoney(remaining)}</small></span><strong class="account-value">${formatMoney(remaining)}</strong><div class="bill-actions">${pix?`<button type="button" data-copy-pix="${escapeAttr(x.bill.paymentValue)}" class="bill-pix-copy" aria-label="Copiar chave Pix de ${escapeAttr(x.bill.name)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/></svg><span>Copiar Pix</span></button>`:''}<button data-paid="${x.bill.id}|${x.index}" class="bill-pay">Marcar como pago</button><button data-partial="${x.bill.id}|${x.index}" class="bill-partial">Pago parcialmente</button></div></article>`;};
  root.innerHTML=`<div class="modal-backdrop page-backdrop" id="billsPageBackdrop"><section class="account-modal bills-page"><button class="modal-close" id="closeBillsPage">×</button><span class="modal-kicker">CONTROLE FINANCEIRO</span><h2>Contas</h2><p>Contas pendentes do mês e relatório de atrasos.</p><div class="bill-section"><h3>Pendentes deste mês</h3><strong class="bill-total">${formatMoney(pending.reduce((s,x)=>s+x.inst.amount-x.inst.paidAmount,0))}</strong>${pending.length?pending.map(card).join(''):'<p class="empty-bills">Nenhuma conta pendente neste mês.</p>'}</div><div class="bill-section overdue-section"><h3>Relatório de contas atrasadas</h3><strong class="bill-total">${formatMoney(overdue.reduce((s,x)=>s+x.inst.amount-x.inst.paidAmount,0))}</strong>${overdue.length?overdue.map(card).join(''):'<p class="empty-bills">Nenhuma conta atrasada. Tudo em dia!</p>'}</div></section></div>`;
  document.querySelector('#closeBillsPage').addEventListener('click',()=>root.innerHTML='');
  document.querySelector('#billsPageBackdrop').addEventListener('click',e=>{if(e.target.id==='billsPageBackdrop')root.innerHTML='';});
  root.querySelectorAll('[data-paid]').forEach(btn=>btn.addEventListener('click',()=>{const [id,idx]=btn.dataset.paid.split('|');updateInstallmentPayment(id,Number(idx),'full');showPendingBillsPage();}));
  root.querySelectorAll('[data-partial]').forEach(btn=>btn.addEventListener('click',async()=>{const [id,idx]=btn.dataset.partial.split('|');const value=await appPrompt('Qual valor foi pago nesta parcela?','','Valor do pagamento');if(value===null)return;const amount=Number(value.replace(',','.'));if(!Number.isFinite(amount)||amount<=0){appAlert('Informe um valor válido.');return;}updateInstallmentPayment(id,Number(idx),'partial',amount);showPendingBillsPage();}));
  root.querySelectorAll('[data-copy-pix]').forEach(btn=>btn.addEventListener('click',async()=>{
    const key=btn.dataset.copyPix;
    try{
      if(navigator.clipboard&&window.isSecureContext) await navigator.clipboard.writeText(key);
      else{
        const field=document.createElement('textarea');field.value=key;field.setAttribute('readonly','');field.style.position='fixed';field.style.opacity='0';document.body.appendChild(field);field.select();
        const copied=document.execCommand('copy');field.remove();if(!copied)throw new Error('copy unavailable');
      }
      const label=btn.querySelector('span');if(label){const previous=label.textContent;label.textContent='Copiado!';btn.classList.add('is-copied');setTimeout(()=>{label.textContent=previous;btn.classList.remove('is-copied');},1600);}
    }catch(error){appAlert('Não foi possível copiar automaticamente. Toque e segure a chave Pix para copiá-la.');}
  }));
}
function updateInstallmentPayment(id,index,type,amount){
  const bills=JSON.parse(localStorage.getItem('mcf-bills')||'[]'), bill=bills.find(b=>b.id===id);if(!bill)return;
  const schedule=ensureSchedule(bill), inst=schedule[index];if(!inst)return;
  const remaining=Number((inst.amount-inst.paidAmount).toFixed(2));
  const paid=type==='full'?remaining:Math.min(amount,remaining);
  if(type==='partial'&&amount>=remaining){appAlert('Para quitar totalmente, use Marcar como pago.');return;}
  inst.payments=inst.payments||[];inst.payments.push({amount:paid,date:new Date().toISOString()});
  inst.paidAmount=Number((inst.paidAmount+paid).toFixed(2));inst.status=inst.paidAmount>=inst.amount-0.009?'paid':'pending';
  const carry=Number((remaining-paid).toFixed(2));
  if(carry>0&&!bill.isRecurring){
    let next=schedule[index+1];
    if(!next){next={number:schedule.length+1,dueDate:addMonths(inst.dueDate,1),amount:0,paidAmount:0,status:'pending',payments:[]};schedule.push(next);bill.installments=schedule.length;}
    next.amount=Number((next.amount+carry).toFixed(2));
  }
  persistBills(bills);
}

function formatMoney(value){return new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(value||0);}
function financeTypeIcon(item,typeClass='finance-type-icon'){
  const type=typeof item==='string'?item:(item?.isLoan?'loan':item?.isInvestment||item?.category==='investimento'?'investment':item?.isFixed?'fixed':item?.isInstallment?'installment':'bill');
  const paths={
    fixed:'<rect x="3.5" y="5" width="17" height="15.5" rx="2.8"/><path d="M7.5 3.5v3M16.5 3.5v3M3.5 9.5h17M8 13h3M8 16.5h6"/>',
    installment:'<path d="M8 4.5 20 7.5v12L8 16.5z"/><path d="M4 7.5v12l12 3M8 4.5 4 7.5M12 9.5l4 1"/>',
    loan:'<path d="M3 10.5h18M5 10.5v7m4-7v7m6-7v7m4-7v7M3 20h18M12 3l9 5H3z"/><path d="M12 12.5v3m-1.5-1.5H13.5"/>',
    investment:'<path d="M3.5 19.5h17M5.5 16l4.2-4.2 3.2 2.4 6.2-7"/><path d="M14.5 7.2h4.6v4.6"/>',
    bill:'<path d="M6 3.5h12a2 2 0 0 1 2 2v15l-3-1.8-3 1.8-3-1.8-3 1.8-3-1.8v-13a2 2 0 0 1 2-2Z"/><path d="M8 8h8M8 12h8M8 16h4"/>',
    casa:'<path d="m3 10.5 9-7 9 7"/><path d="M5.5 9.5v11h13v-11M9.5 20.5v-6h5v6"/>',
    pessoal:'<circle cx="12" cy="7.5" r="3.5"/><path d="M4.5 20c.5-4 3.2-6 7.5-6s7 2 7.5 6z"/>',
    lazer:'<path d="m12 2.8 2.2 6.9 6.9 2.3-6.9 2.2-2.2 6.9-2.3-6.9-6.9-2.2 6.9-2.3z"/><path d="m19 2 .7 2.3L22 5l-2.3.7L19 8l-.7-2.3L16 5l2.3-.7z"/>',
    besteiras:'<path d="M7 3.5h10l1 3H6l1-3Z"/><path d="M6 6.5h12l1.5 13H4.5L6 6.5Z"/><path d="M9 10v5m6-5v5"/>'
  };
  const selected=paths[type]?type:'bill';
  return '<span class="'+typeClass+' finance-type-icon finance-type-'+selected+'" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+paths[selected]+'</svg></span>';
}

function showAccountModal(){
  const root=document.querySelector('#modalRoot');
  root.innerHTML=`<div class="modal-backdrop" id="modalBackdrop"><section class="account-modal"><button class="modal-close" id="closeModal">×</button><span class="modal-kicker">NOVA CONTA</span><h2>Registrar conta</h2><p>Adicione uma conta para começar seu controle financeiro.</p><form id="accountForm"><label>Nome da conta<input name="name" placeholder="Ex.: Conta principal" required maxlength="50"></label><label>Banco ou instituição<input name="bank" placeholder="Ex.: Itaú, Nubank, Caixa"></label><label>Tipo de conta<select name="type"><option>Conta corrente</option><option>Conta poupança</option><option>Carteira digital</option><option>Dinheiro</option><option>Outro</option></select></label><label>Saldo inicial (R$)<input name="balance" type="number" step="0.01" placeholder="0,00" value="0"></label><button class="primary-button submit-button" type="submit">Salvar conta <span>↗</span></button></form></section></div>`;
  document.querySelector('#closeModal').addEventListener('click',()=>root.innerHTML='');
  document.querySelector('#modalBackdrop').addEventListener('click',e=>{if(e.target.id==='modalBackdrop')root.innerHTML='';});
  document.querySelector('#accountForm').addEventListener('submit',e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget);const list=JSON.parse(localStorage.getItem('mcf-accounts')||'[]');
    list.push({id:crypto.randomUUID(),name:String(fd.get('name')).trim(),bank:String(fd.get('bank')||'').trim(),type:String(fd.get('type')),balance:Number(fd.get('balance')||0)});
    localStorage.setItem('mcf-accounts',JSON.stringify(list));root.innerHTML='';render();
  });
}

async function refreshAppContent(indicator){
  const overlay=document.createElement('div');
  overlay.className='refresh-screen-overlay';
  overlay.innerHTML='<div class="refresh-progress-card"><span class="refresh-brand-mark" aria-hidden="true"><i></i><i></i><i></i></span><span class="refresh-main-spinner" aria-hidden="true"></span><strong>Atualizando suas informações</strong><small>Sincronizando seus dados com segurança</small><span class="refresh-progress-track"><i></i></span></div>';
  document.body.appendChild(overlay);
  requestAnimationFrame(()=>overlay.classList.add('is-active'));
  try{
    cloudSyncUser=null;
    await render();
    await new Promise(resolve=>window.setTimeout(resolve,420));
    overlay.classList.add('is-complete');
    await new Promise(resolve=>window.setTimeout(resolve,300));
  }catch(error){
    console.warn('Falha ao atualizar a tela:',error);
    overlay.classList.add('has-error');
    const message=overlay.querySelector('small');
    if(message)message.textContent='Não foi possível concluir. Tente novamente.';
    await new Promise(resolve=>window.setTimeout(resolve,1100));
  }finally{
    overlay.classList.remove('is-active');
    await new Promise(resolve=>window.setTimeout(resolve,260));
    overlay.remove();
    indicator.classList.remove('is-visible','is-ready','is-loading');
    indicator.querySelector('.pull-refresh-label').textContent='Puxe para baixo para atualizar';
  }
}

function setupPullToRefresh(){
  if(document.querySelector('#pullRefreshIndicator')) return;
  const indicator=document.createElement('div');
  indicator.id='pullRefreshIndicator';
  indicator.className='pull-refresh-indicator';
  indicator.innerHTML='<span class="pull-refresh-spinner" aria-hidden="true"></span><span class="pull-refresh-label">Puxe para baixo para atualizar</span>';
  document.body.appendChild(indicator);
  let startY=0,startX=0,pulling=false,ready=false;
  const threshold=88;
  const atTop=()=>Math.max(window.scrollY||0,document.documentElement.scrollTop||0,document.body.scrollTop||0)<=2;
  document.addEventListener('touchstart',event=>{
    if(event.touches.length!==1||!atTop()) return;
    const target=event.target;
    if(target.closest('input,textarea,select,button,[contenteditable="true"],.modal-backdrop')) return;
    startY=event.touches[0].clientY;
    startX=event.touches[0].clientX;
    pulling=true;ready=false;
    indicator.classList.remove('is-ready');
  },{passive:true});
  document.addEventListener('touchmove',event=>{
    if(!pulling||event.touches.length!==1) return;
    const dy=event.touches[0].clientY-startY;
    const dx=Math.abs(event.touches[0].clientX-startX);
    if(dx>Math.abs(dy)||dy<0||!atTop()){pulling=false;indicator.classList.remove('is-visible');return;}
    if(dy<12)return;
    indicator.classList.add('is-visible');
    const progress=Math.min(dy/threshold,1);
    indicator.style.setProperty('--pull-progress',progress);
    if(dy>=threshold){ready=true;indicator.classList.add('is-ready');indicator.querySelector('.pull-refresh-label').textContent='Solte para atualizar';}
    else{ready=false;indicator.classList.remove('is-ready');indicator.querySelector('.pull-refresh-label').textContent='Puxe para baixo para atualizar';}
    if(dy>18&&event.cancelable)event.preventDefault();
  },{passive:false});
  const finish=()=>{
    if(!pulling)return;
    pulling=false;
    if(ready){
      indicator.classList.add('is-loading');
      indicator.querySelector('.pull-refresh-label').textContent='Preparando atualização...';
      refreshAppContent(indicator);
    }else{
      indicator.classList.remove('is-visible','is-ready');
      indicator.querySelector('.pull-refresh-label').textContent='Puxe para baixo para atualizar';
    }
  };
  document.addEventListener('touchend',finish,{passive:true});
  document.addEventListener('touchcancel',finish,{passive:true});
}

function renderAccountDeletionCancellation(){
  const app=document.querySelector('#app');
  const token=new URLSearchParams(window.location.search).get('token')||'';
  app.innerHTML=`<main style="min-height:100dvh;display:grid;place-items:center;padding:24px;background:radial-gradient(circle at 50% 0%,#29313f 0,#0b0e14 58%);color:#f5f7fb;font-family:inherit"><section style="width:min(100%,460px);padding:30px;border:1px solid #3b4656;border-radius:24px;background:rgba(20,25,35,.94);box-shadow:0 24px 80px #0008;text-align:center"><div style="font-size:12px;letter-spacing:2px;color:#f07835;font-weight:800">UPCODE DIGITAL · SEGURANÇA</div><h1 style="font-size:25px;margin:18px 0 10px">Cancelar exclusão da conta</h1><p style="color:#b9c3d1;line-height:1.6">Se você solicitou a exclusão da conta, poderá cancelar agora. Sua conta e seus dados financeiros continuarão preservados.</p><button id="confirmCancelAccountDeletion" style="width:100%;margin-top:18px;border:0;border-radius:13px;padding:16px;background:linear-gradient(135deg,#f58a3b,#e85c24);color:white;font-weight:800;font-size:15px" ${token?'':'disabled'}>CANCELAR EXCLUSÃO</button><p id="cancelDeletionStatus" role="status" style="min-height:24px;color:#b9c3d1;font-size:13px;margin-top:16px"></p></section></main>`;
  const button=app.querySelector('#confirmCancelAccountDeletion');
  const status=app.querySelector('#cancelDeletionStatus');
  button.addEventListener('click',async()=>{
    button.disabled=true;button.textContent='CANCELANDO...';status.textContent='Validando seu link com segurança...';
    try{
      const {data,error}=await supabase.functions.invoke('cancel-account-deletion',{body:{token}});
      if(error)throw error;
      if(data?.error)throw new Error(data.error);
      app.querySelector('section').innerHTML='<div style="font-size:12px;letter-spacing:2px;color:#55d69a;font-weight:800">SOLICITAÇÃO CANCELADA</div><h1 style="font-size:25px;margin:18px 0 10px">Sua conta está preservada</h1><p style="color:#b9c3d1;line-height:1.6">A solicitação de exclusão foi cancelada. Sua conta e seus dados financeiros não serão excluídos.</p><a href="/" style="display:inline-block;margin-top:18px;color:#ff9b5c;font-weight:800">Voltar ao aplicativo</a>';
    }catch(error){
      button.disabled=false;button.textContent='TENTAR NOVAMENTE';
      status.textContent=error.message||'Link inválido, já utilizado ou expirado.';
    }
  });
}
function renderAccountDeletionConfirmation(){
  const app=document.querySelector('#app');
  const token=new URLSearchParams(window.location.search).get('token')||'';
  app.innerHTML=`<main style="min-height:100dvh;display:grid;place-items:center;padding:24px;background:#f3f5f9;color:#292d35;font-family:inherit"><section style="width:min(100%,480px);padding:32px;border:1px solid #e2e6ee;border-radius:24px;background:#fff;box-shadow:0 24px 70px #18243a18;text-align:center"><img src="/icon.svg" alt="Meu Controle &amp; Finanças" style="width:72px;height:72px;border-radius:18px"><div style="margin-top:14px;font-size:12px;letter-spacing:2px;color:#e76a2b;font-weight:800">MEU CONTROLE &amp; FINANÇAS</div><div style="font-size:11px;letter-spacing:2px;color:#e76a2b;font-weight:800;margin-top:24px">UPCODE DIGITAL · SEGURANÇA</div><h1 style="font-size:25px;line-height:1.25;margin:16px 0 12px">Confirmar exclusão permanente</h1><p style="color:#626b78;line-height:1.7">Tem certeza que deseja excluir permanentemente o usuário <strong>${escapeHtml(new URLSearchParams(window.location.search).get('name')||'sua conta')}</strong>?</p><p style="color:#b42318;font-size:14px;font-weight:700;line-height:1.6">Essa ação não poderá ser desfeita. Seus dados financeiros e sua conta serão excluídos.</p><button id="confirmPermanentDeletion" style="width:100%;margin-top:18px;border:0;border-radius:13px;padding:17px 16px;background:#c62828;color:#fff;font-weight:800;font-size:15px" ${token?'':'disabled'}>SIM, EXCLUIR PERMANENTEMENTE</button><a href="/cancel-account-deletion?token=${encodeURIComponent(token)}" style="display:block;margin-top:16px;color:#df702e;font-weight:800;text-decoration:none">Não, quero cancelar a exclusão</a><p id="confirmDeletionStatus" role="status" style="min-height:24px;color:#626b78;font-size:13px;margin-top:16px"></p></section></main>`;
  const button=app.querySelector('#confirmPermanentDeletion');
  const status=app.querySelector('#confirmDeletionStatus');
  button.addEventListener('click',async()=>{
    button.disabled=true;button.textContent='EXCLUINDO SUA CONTA...';status.textContent='Excluindo permanentemente sua conta e todos os seus dados...';
    try{
      const {data,error}=await supabase.functions.invoke('confirm-account-deletion',{body:{token}});
      if(error)throw error;
      if(data?.error)throw new Error(data.error);
      app.querySelector('section').innerHTML='<div style="font-size:12px;letter-spacing:2px;color:#c62828;font-weight:800">EXCLUSÃO CONFIRMADA</div><h1 style="font-size:25px;margin:18px 0 10px">Sua solicitação foi confirmada</h1><p style="color:#626b78;line-height:1.7">A exclusão permanente da conta e dos dados foi autorizada e será processada em instantes. Você já pode fechar esta página.</p>';
    }catch(error){
      button.disabled=false;button.textContent='TENTAR NOVAMENTE';
      status.textContent=error.message||'Link inválido, já utilizado ou expirado.';
    }
  });
}
if(window.location.pathname==='/cancel-account-deletion'){
  renderAccountDeletionCancellation();
}else if(window.location.pathname==='/confirm-account-deletion'){
  renderAccountDeletionConfirmation();
}else{
  setupPullToRefresh();
  render();
}
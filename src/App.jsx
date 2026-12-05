import { useEffect, useState } from "react";
import { createClient } from "@supabase/supabase-js";
import { Activity, ArrowDownLeft, ArrowUpRight, Eye, EyeOff, LayoutDashboard, Wallet, CalendarDays, Settings, Info, LogOut, Plus, Bell, ShieldCheck, Target, Menu, X } from "lucide-react";

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabase = url && key ? createClient(url, key) : null;
const AUTH_REDIRECT_URL = "https://meu-controle-financas.pages.dev/";
const money = v => Number(v || 0).toLocaleString("pt-BR",{style:"currency",currency:"BRL"});
const nav = [{id:"home",label:"Visão geral",Icon:LayoutDashboard},{id:"accounts",label:"Contas",Icon:Wallet},{id:"month",label:"Contas do mês",Icon:CalendarDays},{id:"settings",label:"Configurações",Icon:Settings},{id:"about",label:"Sobre o aplicativo",Icon:Info}];

function Auth({onLogin}) {
 const [mode,setMode]=useState("login"),[email,setEmail]=useState(""),[password,setPassword]=useState(""),[show,setShow]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState(""),[canResend,setCanResend]=useState(false);
 async function submit(e){e.preventDefault();setBusy(true);setError("");setNotice("");setCanResend(false);
  if(!supabase){setError("A conexão com o banco ainda não foi configurada.");setBusy(false);return;}
  const result=mode==="login"
   ?await supabase.auth.signInWithPassword({email,password})
   :await supabase.auth.signUp({email,password,options:{emailRedirectTo:AUTH_REDIRECT_URL}});
  if(result.error){
   setError(result.error.message);
   if(/email not confirmed/i.test(result.error.message))setCanResend(true);
  }else if(mode==="register"&&!result.data.session){
   setNotice("Cadastro criado. Enviamos um novo link de confirmação para seu e-mail.");
   setCanResend(true);
  }else onLogin(result.data.user);
  setBusy(false);
 }
 async function resendConfirmation(){
  if(!supabase||!email){setError("Informe o e-mail usado no cadastro.");return;}
  setBusy(true);setError("");setNotice("");
  const {error}=await supabase.auth.resend({type:"signup",email,options:{emailRedirectTo:AUTH_REDIRECT_URL}});
  if(error)setError(error.message);else setNotice("Novo link enviado. Confira sua caixa de entrada e também o spam.");
  setBusy(false);
 }
 return <main className="auth"><section className="brand"><div className="brandmark"><Activity size={24}/></div><div className="brandname">MEU CONTROLE <b>& FINANÇAS</b></div><div className="eyebrow"><i/> SUA VIDA FINANCEIRA, EM EQUILÍBRIO</div><h1>Clareza para<br/><em>conquistar</em> mais.</h1><p>Uma nova forma de acompanhar seu dinheiro, organizar seus compromissos e chegar mais perto dos seus objetivos.</p><div className="benefits"><div><ShieldCheck/><span><b>Privacidade em primeiro lugar</b><small>Seus dados protegidos e separados por usuário.</small></span></div><div><Target/><span><b>Objetivos no seu ritmo</b><small>Acompanhe cada avanço até sua meta.</small></span></div></div><small className="brandfoot">CONTROLE • PLANEJAMENTO • CONQUISTAS</small></section>
 <section className="authside"><form className="authcard" onSubmit={submit}><div className="mobilebrand"><div className="brandmark"><Activity/></div><b>Meu Controle & Finanças</b></div><div className="eyebrow">BEM-VINDO DE VOLTA</div><h2>{mode==="login"?"Acesse sua conta":"Crie sua conta"}</h2><p className="muted">Entre para acompanhar sua evolução financeira.</p><label>E-mail</label><div className="field"><span>✉</span><input type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="voce@exemplo.com" required autoComplete="email"/></div><label>Senha</label><div className="field"><span>⌑</span><input type={show?"text":"password"} value={password} onChange={e=>setPassword(e.target.value)} placeholder="Sua senha" required minLength={6} autoComplete={mode==="login"?"current-password":"new-password"}/><button type="button" className="eye" onClick={()=>setShow(!show)}>{show?<EyeOff size={17}/>:<Eye size={17}/>}</button></div>{error&&<div className="error">{error}</div>}{notice&&<div className="notice">{notice}</div>}{canResend&&<button type="button" className="outline" disabled={busy} onClick={resendConfirmation}>{busy?"Enviando...":"Reenviar e-mail de confirmação"}</button>}<button className="primary" disabled={busy}>{busy?"Aguarde...":mode==="login"?"Entrar na minha conta":"Criar minha conta"}</button><div className="switch">{mode==="login"?"Ainda não tem uma conta?":"Já possui uma conta?"} <button type="button" onClick={()=>{setMode(mode==="login"?"register":"login");setError("");setNotice("");setCanResend(false);}}>{mode==="login"?"Criar conta":"Entrar"}</button></div><div className="secure"><ShieldCheck size={14}/> Acesso seguro com Supabase Auth</div></form></section></main>
}

function AppShell({user,onLogout}) {
 const [page,setPage]=useState("home"),[mobile,setMobile]=useState(false),[profile,setProfile]=useState(null),[updateState,setUpdateState]=useState("idle"),[latestVersion,setLatestVersion]=useState("");
 const APP_VERSION="0.7.3";
 async function checkForUpdate(){
  setUpdateState("checking");
  try{
   const response=await fetch("/version.json",{cache:"no-store"});
   if(!response.ok)throw new Error("Não foi possível consultar a versão.");
   const info=await response.json();
   const current=APP_VERSION.split(".").map(Number),latest=String(info.version||APP_VERSION).split(".").map(Number);
   const newer=latest.some((part,index)=>part>(current[index]||0)&&latest.slice(0,index).every((n,i)=>n===(current[i]||0)));
   setLatestVersion(info.version||APP_VERSION);
   if(newer){setUpdateState("available");try{const registration=await navigator.serviceWorker?.getRegistration();await registration?.update();}catch{}}
   else setUpdateState("current");
  }catch{setUpdateState("error");}
 }
 function applyUpdate(){window.location.reload();}
 useEffect(()=>{let alive=true;supabase?.from("profiles").select("*").eq("id",user.id).maybeSingle().then(({data})=>{if(alive)setProfile(data)});return()=>{alive=false}},[user.id]);
 const title=nav.find(n=>n.id===page)?.label||"Visão geral";
 return <div className="app"><aside className={mobile?"sidebar open":"sidebar"}><div className="sidebrand"><div className="brandmark"><Activity/></div><span>MEU CONTROLE<b>& FINANÇAS</b></span><button className="closemenu" onClick={()=>setMobile(false)}><X/></button></div><div className="sidecaption">MENU PRINCIPAL</div>{nav.map(({id,label,Icon})=><button key={id} className={page===id?"navitem active":"navitem"} onClick={()=>{setPage(id);setMobile(false)}}><Icon size={18}/>{label}</button>)}<div className="sidebottom"><div className="userchip"><div className="avatar">{(user.email||"U")[0].toUpperCase()}</div><span><b>{profile?.full_name||"Minha conta"}</b><small>{user.email}</small></span></div><button className="navitem" onClick={onLogout}><LogOut size={18}/>Sair da conta</button></div></aside>{mobile&&<div className="scrim" onClick={()=>setMobile(false)}/>}<section className="workspace"><header className="topbar"><button className="menubtn" onClick={()=>setMobile(true)}><Menu/></button><div><small>MEU ESPAÇO</small><b>{title}</b></div><button className="bell"><Bell size={18}/></button><div className="avatar">{(user.email||"U")[0].toUpperCase()}</div></header><main className="content"><div className="welcome"><div><div className="eyebrow">SEU PAINEL FINANCEIRO</div><h1>{page==="home"?"Olá, seja bem-vindo!":title}</h1><p>Acompanhe sua vida financeira com mais tranquilidade.</p></div><span className="datepill">{new Date().toLocaleDateString("pt-BR",{day:"2-digit",month:"long",year:"numeric"})}</span></div>
 {page==="home"||page==="accounts"||page==="month"?<><button type="button" className="balance balance-button" onClick={()=>setPage("settings")} aria-label="Abrir configuração do saldo"><div><small>SALDO TOTAL</small><h2>R$ 0,00</h2><p>Toque aqui para configurar seu saldo e cadastrar seus dados financeiros.</p></div><div className="balanceicon"><Wallet size={28}/></div></button><section className="quick-actions" aria-label="Atalhos financeiros"><button type="button" className="quick-action" onClick={()=>setPage("accounts")}><span className="quick-icon"><Plus/></span><b>Incluir novas contas</b></button><button type="button" className="quick-action" onClick={()=>setPage("accounts")}><span className="quick-icon"><ArrowUpRight/></span><b>Movimentações</b></button><button type="button" className="quick-action" onClick={()=>setPage("settings")}><span className="quick-icon"><Activity/></span><b>Investimentos</b></button><button type="button" className="quick-action" onClick={()=>setPage("settings")}><span className="quick-icon"><Target/></span><b>Objetivos</b></button><button type="button" className="quick-action" onClick={()=>setPage("settings")}><span className="quick-icon"><Settings/></span><b>Configurações</b></button></section><div className="stats"><div className="stat"><span><ArrowUpRight/> RECEITAS DO MÊS</span><b>{money(0)}</b><small>Sem lançamentos cadastrados</small></div><div className="stat"><span><ArrowDownLeft/> DESPESAS DO MÊS</span><b>{money(0)}</b><small>Sem lançamentos cadastrados</small></div><div className="stat"><span><Target/> OBJETIVOS</span><b>0 ativos</b><small>Suas metas em um só lugar</small></div></div><div className="panels"><div className="panel"><div className="panelhead"><div><h3>Movimentações recentes</h3><p>Seus últimos lançamentos financeiros</p></div><button className="outline" onClick={()=>setPage("accounts")}>Ver contas</button></div><div className="empty"><div className="emptyicon"><Wallet/></div><b>Nenhuma movimentação por enquanto</b><p>Quando você registrar suas receitas e despesas, elas aparecerão aqui.</p></div></div><div className="panel goal"><div className="panelhead"><div><h3>Seus objetivos</h3><p>Pequenos passos, grandes conquistas</p></div></div><div className="empty"><Target size={28}/><b>Suas metas começam aqui</b><p>Em breve você poderá acompanhar seus objetivos financeiros.</p></div></div></div></>:page==="settings"?<div className="panel"><h3>Configurações</h3><p className="muted">Preferências da sua conta e do aplicativo.</p><div className="settingrow"><span><b>Conta conectada</b><small>{user.email}</small></span><span className="status">Segura</span></div><button className="outline" onClick={onLogout}>Sair da conta</button></div>:<div className="panel about"><div className="brandmark"><Activity/></div><h2>Meu Controle & Finanças</h2><p>Clareza para conquistar mais. Organize suas contas, acompanhe seu dinheiro e planeje seus próximos objetivos.</p><small>Versão 0.7.3</small></div>}
 <footer>MEU CONTROLE & FINANÇAS <span>•</span> <button type="button" className="version-check" onClick={checkForUpdate} disabled={updateState==="checking"} aria-label="Verificar atualizações">VERSÃO {APP_VERSION}</button> {updateState==="checking"&&<small className="update-feedback">VERIFICANDO...</small>} {updateState==="current"&&<small className="update-feedback">APP ATUALIZADO</small>} {updateState==="available"&&<button type="button" className="update-badge" onClick={applyUpdate}>UPDT {latestVersion} · ATUALIZAR</button>} {updateState==="error"&&<small className="update-feedback">NÃO FOI POSSÍVEL VERIFICAR</small>} <span>•</span> SEUS DADOS SÃO PRIVADOS</footer></main></section></div>
}

export default function App(){
 const [user,setUser]=useState(null),[ready,setReady]=useState(false);
 useEffect(()=>{if(!supabase){setReady(true);return;}supabase.auth.getSession().then(({data})=>{setUser(data.session?.user||null);setReady(true)});const {data:{subscription}}=supabase.auth.onAuthStateChange((_event,session)=>setUser(session?.user||null));return()=>subscription.unsubscribe()},[]);
 async function logout(){await supabase?.auth.signOut();setUser(null)}
 if(!ready)return <div className="loading">Preparando seu espaço financeiro...</div>;
 return user?<AppShell user={user} onLogout={logout}/>:<Auth onLogin={setUser}/>;
}

import { createClient } from '@supabase/supabase-js';
import './style.css';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabase = SUPABASE_URL && SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;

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
        <div class="brand"><span class="brand-mark"><i></i><i></i><i></i></span><span>Meu Controle <b>&</b> Finanças</span></div>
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
  document.querySelector('#switchUser').addEventListener('click', () => {
    const next = prompt('Qual nome deseja exibir?', savedName);
    if (next && next.trim()) { localStorage.setItem('mcf-user-name', next.trim()); render(); }
  });
  document.querySelector('#helpBtn').addEventListener('click', () => alert('Entre com seu e-mail e senha para acessar sua área financeira.'));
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
        <div class="login-heading"><div class="eyebrow">MEU CONTROLE & FINANÇAS</div><h1>${mode==='login'?'Acesse sua conta':'Crie sua conta'}</h1><p>${mode==='login'?'Que bom ter você por aqui novamente.':'Comece a organizar sua vida financeira.'}</p></div>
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
  localStorage.setItem('mcf-user-email', email);
  if (!supabase) { notice='A conexão de acesso ainda não está configurada. Tente novamente mais tarde.'; render(); return; }
  busy=true; notice=''; render();
  try {
    if (mode==='login') {
      const {error}=await supabase.auth.signInWithPassword({email,password});
      if (error) throw error;
      localStorage.setItem('mcf-user-name', email.split('@')[0]);
      notice='Login realizado com sucesso.';
    } else if (mode==='signup') {
      const name=String(data.get('name')||'').trim();
      const {error}=await supabase.auth.signUp({email,password,options:{data:{full_name:name}}});
      if (error) throw error;
      localStorage.setItem('mcf-user-name', name || email.split('@')[0]);
      notice='Conta criada. Verifique seu e-mail caso a confirmação esteja habilitada.';
    } else {
      const {error}=await supabase.auth.resetPasswordForEmail(email);
      if (error) throw error;
      notice='Enviamos as instruções de recuperação para seu e-mail.';
    }
  } catch(err) { notice=err.message || 'Não foi possível concluir. Confira os dados e tente novamente.'; }
  busy=false; render();
}
async function render() {
  if (supabase) {
    const {data:{session}}=await supabase.auth.getSession();
    if (session) { authenticatedView(session); return; }
  }
  screen==='welcome'?welcomeView():loginView();
}
function authenticatedView(session) {
  const name=session.user.user_metadata?.full_name || session.user.email?.split('@')[0] || savedName;
  app.innerHTML=`<main class="login-screen signed-in"><div class="login-glow"></div><section class="signed-card"><div class="login-symbol"><span class="brand-mark large"><i></i><i></i><i></i></span></div><div class="eyebrow">ACESSO CONFIRMADO</div><h1>Olá, ${escapeHtml(name)}.</h1><p>Sua conta está conectada. A próxima etapa será montar seu painel financeiro.</p><button class="primary-button submit-button" id="signOut">Sair da conta</button></section></main>`;
  document.querySelector('#signOut').addEventListener('click',async()=>{await supabase.auth.signOut();screen='welcome';render();});
}
render();
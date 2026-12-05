# Meu Controle & Finanças — versão inicial

Aplicativo PWA em desenvolvimento com React + Vite + Supabase.

## O que já está preparado
- Tela de login e cadastro com Supabase Auth (e-mail e senha).
- Layout responsivo com tema automático do dispositivo e opções claro/escuro.
- Menu lateral: Capa, Contas, Contas do mês, Configurações e Sobre.
- Primeira estrutura de dashboard e cadastro de contas.
- Projeto Supabase independente e schema inicial com RLS por usuário.

## Configuração local
1. Instale Node.js LTS.
2. Copie .env.example para .env.local.
3. Preencha VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY com a URL e a chave publishable do projeto Supabase.
4. Execute npm install.
5. Execute npm run dev.

## Publicação
Conecte este repositório ao Cloudflare Pages usando:
- Build command: npm run build
- Build output directory: dist
- Variáveis: VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY

## Importante
Esta é a base visual e técnica inicial, não uma versão pronta para uso financeiro real.
A geração automática de ocorrências recorrentes, upload seguro de comprovantes, notificações e integração dos gráficos com lançamentos ainda precisam ser implementados e testados antes da publicação.
Não use dados demonstrativos como dados financeiros reais.

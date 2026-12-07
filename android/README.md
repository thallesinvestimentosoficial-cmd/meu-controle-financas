# Android — Meu Controle & Finanças

Aplicativo Android baseado no PWA publicado em:

- Site: https://meu-controle-financas.pages.dev
- Manifesto: https://meu-controle-financas.pages.dev/manifest.webmanifest
- Application ID: `br.com.upcodedigital.meucontrolefinancas`
- Nome na Play Store: Meu Controle & Finanças
- Desenvolvedora: UPCODE DIGITAL
- Versão inicial sugerida: 1.0.0 (versionCode 1)

## Tecnologia

Usar Trusted Web Activity (TWA) com Bubblewrap. O Android abre o PWA em tela cheia, mantendo o aplicativo web como fonte principal. O domínio precisa ser validado por Digital Asset Links para evitar a barra do navegador.

## Requisitos no Windows

- Node.js 18 ou superior
- JDK 17
- Bubblewrap CLI (instalado no passo abaixo)
- Conexão com a internet para baixar ferramentas Android

## Gerar o projeto e o AAB

Abra o PowerShell em uma pasta vazia destinada ao projeto Android e execute:

```powershell
npm install -g @bubblewrap/cli
bubblewrap init --manifest="https://meu-controle-financas.pages.dev/manifest.webmanifest"
```

Durante a configuração, confirme:
- Application ID / Package ID: `br.com.upcodedigital.meucontrolefinancas`
- Nome: `Meu Controle & Finanças`
- Nome curto: `Meu Financeiro`
- Host: `meu-controle-financas.pages.dev`
- Start URL: `/`
- Display: `standalone`
- Orientação: `portrait`
- Cores: tema `#e96724`, fundo `#111111`

O Bubblewrap solicitará a criação de uma chave de assinatura. Crie a chave e guarde o arquivo keystore e as senhas em local seguro, fora do GitHub. Não envie a chave nem senhas por chat.

Depois execute:

```powershell
bubblewrap validate --url="https://meu-controle-financas.pages.dev"
bubblewrap build
```

O processo de build gera o App Bundle assinado `app-release-bundle.aab` e um APK para teste. O AAB é o arquivo enviado à Play Console.

## Digital Asset Links — etapa após a assinatura

Depois do primeiro build, obtenha o SHA-256 do certificado de upload. O arquivo `.well-known/assetlinks.json` precisa conter:
- namespace: `android_app`
- package_name: `br.com.upcodedigital.meucontrolefinancas`
- sha256_cert_fingerprints: SHA-256 real do certificado

O arquivo final será publicado em:

`https://meu-controle-financas.pages.dev/.well-known/assetlinks.json`

Não publicar um fingerprint de exemplo. Se o Google Play App Signing for ativado, também será necessário adicionar o fingerprint do certificado de assinatura do app mostrado na Play Console.

## Segurança da chave

- Não fazer commit do `android.keystore`, `*.jks`, `*.keystore`, arquivos de senha ou credenciais da Play Console.
- Ativar o Play App Signing na Play Console e manter uma cópia segura da chave de upload.
- Nunca reutilizar o pacote do aplicativo Pedidos IPM.

## Publicação

Enviar `app-release-bundle.aab` para uma faixa de teste interno/fechado na Google Play Console. Completar a ficha da loja, classificação indicativa, declarações de dados, política de privacidade e requisitos de teste da conta antes de solicitar produção.

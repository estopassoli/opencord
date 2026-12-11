<div align="center">

<a href="https://opencord.pro">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/logo-dark.svg">
    <img src="docs/readme/logo.svg" alt="OpenCord" width="240">
  </picture>
</a>

### Chat, voz e Go Live com áudio do sistema para grupos de amigos

Servidores com canais de texto e voz, DMs e transmissão de tela.<br>
Software livre, no navegador, no app para computador ou no seu próprio servidor.

[Site](https://opencord.pro) · [App no navegador](https://app.opencord.pro) · [Como rodar](#como-rodar) · [Como contribuir](#como-contribuir)

<br>

![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-5fa04e?style=flat-square&logo=nodedotjs&logoColor=white)
![pnpm 12](https://img.shields.io/badge/pnpm-12-f69220?style=flat-square&logo=pnpm&logoColor=white)
![TypeScript 6](https://img.shields.io/badge/TypeScript-6-3178c6?style=flat-square&logo=typescript&logoColor=white)
![NestJS 11](https://img.shields.io/badge/NestJS-11-e0234e?style=flat-square&logo=nestjs&logoColor=white)
![Fastify 5](https://img.shields.io/badge/Fastify-5-000000?style=flat-square&logo=fastify&logoColor=white)
![Socket.IO 4](https://img.shields.io/badge/Socket.IO-4-010101?style=flat-square&logo=socketdotio&logoColor=white)
![React 19](https://img.shields.io/badge/React-19-149eca?style=flat-square&logo=react&logoColor=white)
![Vite 7](https://img.shields.io/badge/Vite-7-646cff?style=flat-square&logo=vite&logoColor=white)
![Electron 44](https://img.shields.io/badge/Electron-44-47848f?style=flat-square&logo=electron&logoColor=white)
![Tauri 2](https://img.shields.io/badge/Tauri-2-24c8db?style=flat-square&logo=tauri&logoColor=white)
![Prisma 6](https://img.shields.io/badge/Prisma-6-2d3748?style=flat-square&logo=prisma&logoColor=white)
![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-4169e1?style=flat-square&logo=postgresql&logoColor=white)
![Redis 8](https://img.shields.io/badge/Redis-8-ff4438?style=flat-square&logo=redis&logoColor=white)
![LiveKit 1.13](https://img.shields.io/badge/LiveKit-1.13-1f8cf9?style=flat-square&logo=livekit&logoColor=white)
![Turborepo 2](https://img.shields.io/badge/Turborepo-2-ef4444?style=flat-square&logo=turborepo&logoColor=white)
<br>
![Plataformas: Web, Windows, macOS e Linux](https://img.shields.io/badge/plataformas-Web_%7C_Windows_%7C_macOS_%7C_Linux-555555?style=flat-square)
[![Licença AGPL-3.0](https://img.shields.io/badge/licen%C3%A7a-AGPL--3.0-a42e2b?style=flat-square)](LICENSE)

<br>

[![Baixar para Windows](https://img.shields.io/badge/Windows-Baixar-0078d4?style=for-the-badge)](https://opencord.pro/#s-download)
[![Baixar para macOS](https://img.shields.io/badge/macOS-Baixar-000000?style=for-the-badge&logo=apple&logoColor=white)](https://opencord.pro/#s-download)
[![Baixar para Linux](https://img.shields.io/badge/Linux-Baixar-f4a100?style=for-the-badge&logo=linux&logoColor=white)](https://opencord.pro/#s-download)

<br>

<img src="docs/readme/hero.webp" alt="Canal #geral do servidor Turma do Sábado com a conversa da turma, a lista de canais de texto e voz e os membros online" width="100%">

<sub>Canal #geral do servidor de demonstração "Turma do Sábado", numa instância local com pessoas fictícias.</sub>

</div>

<br>

## O que é

O OpenCord é um app de chat e voz para grupos de amigos. Cada servidor tem canais de texto e de voz, cargos e permissões, e a turma conversa, entra em chamada, liga a webcam e transmite a tela com o som do jogo. Ele roda no navegador, inclusive no celular, e no app para Windows, macOS e Linux. Quem quiser independência pode hospedar o próprio servidor.

O nome vem de _open source_ + Discord: uma alternativa aberta, com marca, interface e código próprios. **O projeto não tem nenhum vínculo com o Discord.**

> **Projeto sem fins lucrativos.** O OpenCord é um projeto pessoal, feito para usar com os amigos. Não tem plano pago, anúncios, venda de dados, rastreamento de marketing nem intenção de virar produto comercial. A instância pública é mantida pelo autor do próprio bolso enquanto for viável.

Este repositório é um monorepo com a API, a interface (servida no navegador e empacotada no app), o app do Windows em Tauri, os bots oficiais, o SDK de bots, a landing page e a infraestrutura para hospedar.

## Funcionalidades

### Usar agora

- **No navegador:** abra [app.opencord.pro](https://app.opencord.pro) e entre só com um apelido ou com uma conta. Só com apelido, a identidade fica salva naquele navegador; com conta (apelido e senha, e-mail opcional), ela vale em qualquer dispositivo.
- **App para computador:** baixe em [opencord.pro](https://opencord.pro/#s-download). O botão sugere o instalador do seu sistema: `.exe` para Windows, `.dmg` para macOS (Apple Silicon e Intel), `.AppImage` ou `.deb` para Linux.
- Os instaladores ainda não têm assinatura digital. No Windows, o SmartScreen pode avisar: clique em "Mais informações" e depois em "Executar assim mesmo". No macOS, libere a primeira abertura em Ajustes do Sistema → Privacidade e Segurança. No Linux, dê permissão de execução ao `.AppImage` (`chmod +x`).
- O app avisa quando sai uma versão nova e instala quando você clica em "Atualização pronta".
- O Go Live com **áudio do sistema** funciona só no app para Windows. No navegador, no macOS e no Linux, a transmissão de tela vai sem o som do computador.

A instância pública é de uso livre e sem garantias. As chamadas são criptografadas até o servidor de mídia, mas **não de ponta a ponta**, então não use para nada sensível. Mais em [`docs/SECURITY.md`](docs/SECURITY.md).

### Texto

<img src="docs/readme/texto.webp" alt="Canal #marcar-jogo com uma enquete de horário do campeonato, respostas em thread e reações" width="100%">

- Canais de texto com markdown, menções, reações, GIFs, anexos, mensagens fixadas e busca.
- Respostas viram threads leves, abertas pelo link "ver thread".
- Enquetes com 2 a 10 opções e prazo de 1 hora a 1 semana.
- DMs e grupos fora dos servidores, e mensagens de voz de até 5 minutos.

### Voz

<img src="docs/readme/voz.webp" alt="Canal de voz sala-de-jogos com cinco pessoas na chamada: duas falando, uma com a câmera ligada e duas com o microfone desligado" width="100%">

- Chamadas de voz e vídeo com supressão de ruído, detecção de voz ou aperte para falar (PTT) e volume por pessoa.
- A chamada reconecta sozinha quando a rede cai por alguns segundos.
- Salas temporárias: quem entra no canal "criador de salas" ganha uma sala própria, que some quando esvazia.
- Gravação da chamada em MP4, disponível por 24 horas, pelo app para computador.

### Go Live

<img src="docs/readme/golive.webp" alt="Transmissão de tela de um jogo em foco, assistida por outra pessoa no canal de voz" width="100%">

- Transmita um monitor ou uma janela. Quem está na sala clica em "Assistir".
- Uma transmissão em foco, duas lado a lado, numa janela separada ou em tela cheia.
- Até 1440p a 60 quadros por segundo com codificação pela placa de vídeo.
- No app para Windows: áudio do sistema sem as vozes da chamada, detecção de jogo e overlay.
- Clipes: Shift+F10 salva os últimos segundos de um jogo detectado (no app para Windows). Dá para cortar, exportar e compartilhar arquivos de até 1 GB, e os "Melhores momentos" ordenam os clipes pelas reações.

### Atividades

- Música com fila e DJ, efeitos sonoros e "Assistir juntos" com vídeos do YouTube.
- As atividades também funcionam no navegador do celular.

### Servidores

- Cargos e permissões por canal, e cargos por reação.
- Eventos com "Vou" e "Talvez" e lembrete 15 minutos antes.
- Importação de um modelo de servidor do Discord, com categorias, canais e cargos (sem mensagens e sem membros).
- 16 temas, 12 escuros e 4 claros, além do visual Vidro (o das telas acima).

### Bots, webhooks e Slack

- Bots oficiais prontos para adicionar ao servidor, em `apps/bots`.
- SDK [`@opencord-chat/bot`](packages/bot-sdk) no npm, com comandos de barra, botões, menus e formulários. O guia está em [`docs/BOTS.md`](docs/BOTS.md).
- Webhooks para postar num canal a partir de outro sistema, e uma ponte com o Slack ([`docs/SLACK.md`](docs/SLACK.md)).

## Arquitetura

```mermaid
flowchart TB
    pessoas(["Pessoas no navegador e no app"]) --> app

    app["apps/desktop e apps/desktop-tauri<br>Interface React<br>navegador, Electron e Tauri"] -->|"HTTPS e Socket.IO"| api
    app -->|"WebRTC"| lk
    app -.->|"rede bloqueada"| turn["coturn<br>TURN"]
    turn -.-> lk

    api["apps/api<br>NestJS + Fastify"] --> db[("PostgreSQL<br>Prisma")]
    api --> redis[("Redis")]
    api --> files["Arquivos<br>disco ou S3"]
    api -->|"tokens"| lk["LiveKit<br>SFU de voz, vídeo e tela"]
    lk -->|"webhooks"| api

    bots["apps/bots<br>bots oficiais e SDK"] --> api
    site["site/<br>landing opencord.pro"] -->|"lista de instaladores"| api
```

A mídia nunca passa pela API nem pelo Socket.IO: voz, vídeo e tela vão direto do app ao LiveKit. A API emite os tokens de acesso às salas e recebe os webhooks do LiveKit.

| Parte | Pasta | O que faz |
|---|---|---|
| API | `apps/api` | REST e Socket.IO (chat, presença e sinalização), tokens e webhooks do LiveKit, arquivos e a lista de instaladores em `GET /downloads/desktop`. |
| Interface e app | `apps/desktop` | Interface React (Vite), servida no navegador em app.opencord.pro e empacotada no Electron, com `contextIsolation`, sandbox e IPC validado. Gera os instaladores de macOS e Linux. |
| App do Windows | `apps/desktop-tauri` | A mesma interface em Tauri. É dele o instalador do Windows publicado ([ADR-0062](docs/adr/0062-app-desktop-em-tauri-com-live-nativa.md)). |
| Bots oficiais | `apps/bots` | Os bots públicos da instância (YOU6, Dínamo, Carlos, Dank Mineiro, Tíquete e Oráculo). |
| SDK de bots | `packages/bot-sdk` | Pacote `@opencord-chat/bot`, publicado no npm. |
| Contratos | `packages/contracts` | Schemas Zod, permissões e o protocolo realtime. |
| Banco | `packages/db` | Schema Prisma, migrações e seed. |
| Mídia | `packages/media` | Máquinas de estado de voz e de transmissão, perfis de qualidade, PTT e detecção de voz. |
| Design | `packages/ui` | Tokens de design, ícones (Hugeicons) e avatar. |
| Infra | `infra/` | Docker Compose, Dockerfiles, LiveKit e coturn. |
| Landing | `site/` | Página estática de opencord.pro, servida pelo nginx do serviço `web`. |

## Stack

| Camada | Tecnologias |
|---|---|
| API | NestJS 11 sobre Fastify 5, Socket.IO 4, Zod 4 |
| Dados | Prisma 6 com PostgreSQL 18, Redis 8 |
| Mídia | LiveKit 1.13 (SFU WebRTC) e coturn 4.7 |
| Interface | React 19, Vite 7, ícones Hugeicons, fonte Inter |
| Apps | Electron 44 (macOS e Linux) e Tauri 2 (Windows) |
| Integrações | SDK `@opencord-chat/bot`, webhooks e ponte com o Slack |
| Infra | Docker Compose, nginx, GitHub Actions (CI, instaladores das três plataformas e releases) |
| Monorepo e testes | pnpm 12, Turborepo 2, TypeScript 6, Vitest, ESLint, Prettier |

## Estrutura do repositório

```text
apps/
  api/             API NestJS + Fastify, Socket.IO e integração com o LiveKit
  desktop/         interface React (navegador) e app Electron
  desktop-tauri/   a mesma interface em Tauri (instalador do Windows)
  bots/            bots oficiais da instância
packages/
  contracts/       schemas Zod, permissões e protocolo realtime
  db/              schema Prisma, migrações e seed
  media/           estados de voz e transmissão, PTT e detecção de voz
  ui/              tokens de design, ícones e avatar
  bot-sdk/         SDK de bots publicado no npm
infra/             Docker Compose, Dockerfiles, LiveKit e coturn
site/              landing page de opencord.pro
scripts/           ambiente de dev, backup, restauração e releases
spikes/            provas de viabilidade, com evidências
docs/              PRD, SDD, arquitetura, ADRs, pesquisa e plano
```

## Como rodar

Pré-requisitos: Linux ou WSL, Node.js 24, pnpm 12, PostgreSQL 18 e Redis 8 rodando na máquina, e `curl` para baixar o LiveKit.

```bash
pnpm install
cp .env.example .env
```

Os valores do `.env.example` já servem para rodar local: banco `opencord_dev`, Redis no banco 10 e LiveKit com a chave de dev em `localhost:7880`. Ajuste `DATABASE_URL` e `REDIS_URL` se o seu PostgreSQL ou Redis usam outro usuário, senha ou banco. As integrações externas (e-mail, GIFs, YouTube, Spotify e moderação por IA) ficam desligadas sem as chaves.

Banco e dados iniciais. O Prisma lê a URL do banco de `packages/db/.env`, então copie a linha antes de migrar:

```bash
grep '^DATABASE_URL=' .env > packages/db/.env
pnpm db:generate
pnpm db:migrate
pnpm db:seed    # cria a conta do dono (owner@opencord.local) e o servidor "OpenCord"
```

A senha de dev da conta do dono está em [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md#desenvolvimento-nativo-validado).

LiveKit. O script de dev procura o binário em `.tools/livekit/` (pasta ignorada pelo Git):

```bash
V=1.13.10; mkdir -p .tools/livekit && cd .tools/livekit
curl -sSLO https://github.com/livekit/livekit/releases/download/v$V/livekit_${V}_linux_amd64.tar.gz
curl -sSLO https://github.com/livekit/livekit/releases/download/v$V/checksums.txt
grep linux_amd64 checksums.txt | sha256sum -c - && tar xzf livekit_${V}_linux_amd64.tar.gz
cd ../..
```

Ambiente de dev:

| Comando | O que sobe | Porta |
|---|---|---|
| `scripts/dev.sh` | LiveKit, API em modo watch e a interface no Vite | 7880, 3000 e 5173 |

As três portas precisam estar livres. Com tudo no ar, abra `http://localhost:5173` no navegador. `curl http://localhost:3000/health` responde `database`, `redis` e `livekit` com `ok`. Para abrir o app Electron no Windows apontando para esse Vite, siga a seção "Desenvolvimento nativo" do [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md#desenvolvimento-nativo-validado).

Build, typecheck, lint, testes e formatação:

```bash
pnpm turbo run build typecheck lint test
pnpm format:check
```

Os testes de integração da API, com PostgreSQL, Redis e LiveKit reais, estão descritos no [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Ambientes

| | Produção | Local |
|---|---|---|
| Branch | `main` | a sua |
| Landing | opencord.pro | |
| App no navegador | app.opencord.pro | `http://localhost:5173` |
| API e Socket.IO | api.opencord.pro | `http://localhost:3000` |
| Mídia | LiveKit da instância pública | LiveKit em `localhost:7880` |
| Dados | reais | banco local com o seed |

A instância pública roda as mesmas imagens Docker deste repositório (`infra/docker`). As migrações não rodam na subida da API: cada deploy com migração nova aplica `prisma migrate deploy` antes. Todo push no `main` que mexe em `apps/desktop`, `packages` ou no lockfile gera uma versão nova dos instaladores e a release correspondente no GitHub. Os detalhes estão em [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

**Hospedar o seu.** Num servidor Linux com Docker, aponte dois domínios com TLS no seu proxy reverso, um para a API e outro para o LiveKit, e abra as portas de mídia direto para o LiveKit (443/TCP no proxy, 7881/TCP e 50000-50100/UDP no LiveKit, 3478 e 5349 no coturn). Depois preencha `infra/docker/.env` a partir do `.env.example`, troque as chaves do LiveKit e do coturn e suba com `docker compose -f infra/docker/docker-compose.yml up -d --build`. Os instaladores oficiais só conectam na instância pública, então gere os seus pelo workflow "Desktop (instaladores)" com o input `server_url`. O passo a passo completo está em [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md), e o CI sobe essa stack a cada push (job `self-host-compose`).

## Como contribuir

1. Leia o [`CONTRIBUTING.md`](CONTRIBUTING.md), o [`CLAUDE.md`](CLAUDE.md), o [`docs/SDD.md`](docs/SDD.md) e o [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md).
2. Rode o projeto como em [Como rodar](#como-rodar).
3. Antes do PR, rode `pnpm format:check` e `pnpm turbo run build typecheck lint test`, e os testes de integração se mexeu na API.
4. Abra o PR para a `main` com o que mudou, por quê e como testar.

Regras que valem para todo PR:

- TypeScript estrito, sem `any`. Contrato novo entre app e API vai em `packages/contracts`, com Zod.
- Ícones só pelo componente `Icon` de `packages/ui`.
- Mudança de arquitetura pede um ADR em `docs/adr` e a entrada em [`docs/DECISIONS.md`](docs/DECISIONS.md).
- Mudança de mídia pede teste manual em dois PCs Windows em redes diferentes.
- Nada de copiar nome, marca, imagens ou código do Discord.

Vulnerabilidades se relatam em privado, como explica o [`SECURITY.md`](SECURITY.md). Bugs vão para as [issues](https://github.com/estopassoli/opencord/issues) ou para o canal #reportar-bugs da instância pública.

## Documentação

O projeto começou como um pacote de especificação (PRD, SDD, arquitetura, plano de testes e plano em fases) e foi implementado com o Claude Code seguindo esse plano e as regras do [`CLAUDE.md`](CLAUDE.md). Cada decisão de arquitetura tem um ADR, e o andamento, com evidências e bloqueios, fica no plano de implementação.

| Documento | Assunto |
|---|---|
| [`docs/PRD.md`](docs/PRD.md) | Produto: público, escopo e requisitos |
| [`docs/SDD.md`](docs/SDD.md) | Especificação técnica |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Visão geral da arquitetura |
| [`docs/MEDIA_ARCHITECTURE.md`](docs/MEDIA_ARCHITECTURE.md) | Voz, vídeo e Go Live |
| [`docs/REALTIME_PROTOCOL.md`](docs/REALTIME_PROTOCOL.md) | Eventos do Socket.IO |
| [`docs/DATABASE.md`](docs/DATABASE.md) | Modelo de dados |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Modelo de ameaça e controles |
| [`docs/DESIGN_SYSTEM.md`](docs/DESIGN_SYSTEM.md) | Tokens, temas e componentes |
| [`docs/BOTS.md`](docs/BOTS.md) | SDK e API de bots |
| [`docs/SLACK.md`](docs/SLACK.md) | Ponte com o Slack |
| [`docs/SELF_HOSTING.md`](docs/SELF_HOSTING.md) | Hospedar o seu e rodar em dev |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | Instância pública, instaladores e releases |
| [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md) | Plano de testes |
| [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) | Fases, gates e evidências |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) e [`docs/adr/`](docs/adr) | Decisões e alternativas descartadas |
| [`docs/research/`](docs/research) e [`spikes/`](spikes) | Pesquisas e provas de viabilidade, como o áudio do sistema no Windows |
| [`docs/SDD_PACK_README.md`](docs/SDD_PACK_README.md) | Como o pacote de especificação está organizado |

## Licença

Distribuído sob a licença [AGPL-3.0](LICENSE). Você pode usar, modificar e hospedar livremente, inclusive para outras pessoas. Se rodar uma **versão modificada** como serviço, precisa disponibilizar o código-fonte dessa versão a quem usa.

Créditos de terceiros: ícones [Hugeicons](https://hugeicons.com) (MIT) e fonte [Inter](https://rsms.me/inter/) (OFL-1.1, `site/assets/INTER-LICENSE.txt`). As dependências têm as próprias licenças (MIT, Apache-2.0, BSD e ISC).

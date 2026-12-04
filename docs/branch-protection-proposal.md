# Proposta: proteção de `master` e `gh-pages` (NÃO aplicada)

Status: proposta para o Gabriel decidir. Nada foi alterado no GitHub.

## Por que

Auditoria (achado M2): `master` e `gh-pages` estavam com `protected: false`. Sem proteção,
qualquer credencial com escrita (por exemplo o `GH_PAT` usado pelo Upptime) pode fazer
force-push ou apagar a branch no repositório público.

## Quem escreve nessas branches

- `master`: o **Upptime Bot** faz push direto (history, graphs, README, summary) pelos workflows
  Uptime / Response Time / Graphs / Summary CI, usando `secrets.GH_PAT` (ou token de GitHub App,
  se configurado). Também recebe push humano via PR quando houver.
- `gh-pages`: publicado por `peaceiris/actions-gh-pages@v4` (Static Site CI / Setup CI) com o
  mesmo token; `force_orphan: "false"`.

## O que quebraria o Upptime

- **Require a pull request before merging**: quebraria os commits automáticos do bot, que fazem
  push direto. Não usar, a menos que o bot/token entre na lista de bypass.
- **Require status checks**: pode bloquear commits do bot se o check exigido não rodar nesses
  pushes (vários commits do bot têm `[skip ci]`). Não usar.
- **Require signed commits / linear history**: os commits do bot não são assinados; não usar.
- **Restrict who can push** (só em repos de organização): bloquearia o bot se o dono do `GH_PAT`
  não estiver na lista. Não usar sem incluir esse ator.
- **Block force pushes** e **Block deletions**: compatíveis. O bot faz push normal
  (fast-forward); `force_orphan: "false"` no deploy do site.

## Configuração proposta (rulesets do repositório)

Ruleset 1 — `protect-master-gh-pages`:
- Target: branches `master` e `gh-pages`
- Enforcement: Active
- Rules:
  - [x] Block force pushes
  - [x] Restrict deletions
  - [ ] Require a pull request before merging (desligado: o bot faz push direto)
  - [ ] Require status checks to pass (desligado)
  - [ ] Require signed commits (desligado)
- Bypass list: vazia. Se no futuro for preciso exigir PR para humanos, adicionar o ator do
  `GH_PAT` (usuário dono do PAT) ou o GitHub App do Upptime como bypass — só então.

Opcional (ruleset 2, só para humanos): exigir PR em `master` **com bypass** para o ator do bot.
Não recomendado agora porque o ator exato do token (usuário x GitHub App) não foi verificado.

## Verificação depois de aplicar (quando o Gabriel aprovar)

1. Esperar um ciclo do Uptime CI (até ~5–15 min, o agendamento do GitHub pode atrasar) e conferir
   que o commit do Upptime Bot entrou em `master`.
2. Conferir um run do Static Site CI e que `gh-pages` recebeu o deploy.
3. Tentar (sem executar de verdade) confirmar nas configurações que force-push e deleção estão
   bloqueados.

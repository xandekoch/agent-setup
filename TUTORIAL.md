# Operar o ciclo

Uma task, um arquivo, um comando por passo. Você decide e aceita; os agentes fazem o resto. O mais importante vem primeiro.

## 1. As três coisas que você faz

1. **Decidir.** Abra o capitão: uma sessão do harness de `roles.captain` (hoje Claude) numa aba do Herdr, com a skill `captain`. Ele roda `ag board` (você também pode) e mostra, em ordem de importância:
   - as decisões que são suas, cada uma como pergunta fechada com recomendação;
   - as entregas prontas para aceite;
   - os acessos faltando, com o comando de uma linha;
   - o que está rodando.

   Responda em linguagem natural. O capitão grava a resposta na task e o agente retoma.
2. **Aceitar.** `ag accept <task>` sobe o app no ar com banco e portas da task, mostra o roteiro e abre o relatório de evidência: vídeos e capturas das jornadas da task em desktop, celular e tema escuro, os cenários HTTP e o SQL da mudança. A tabela da task diz, critério por critério, o que tem evidência e o que ficou não verificado. Aprove ou recuse em uma linha.
3. **Destravar acesso.** Quando aparecer `Acesso pendente: X → comando`, rode o comando no terminal (no Claude Code, `! comando` roda na própria sessão) e responda "feito".

## 2. O ciclo de uma task

`new → run → check → review → accept → merge`. O estado e a evidência ficam no arquivo da task (`docs/tasks/T-NNN.md` na casa do projeto).

| Passo | Quem | O que sai |
| --- | --- | --- |
| `ag new [projeto] "<pedido>"` | planejador (skill `brief`) | cria o rascunho e preenche tamanho, risco, critérios, roteiro e pendências. Marca `pronta` quando as decisões estão resolvidas. |
| `ag run <task> [--force]` | implementador (skill `implement`) | exige `pronta` por padrão. Em Herdr, respeita os limites de agentes do projeto e da máquina. Cria e prepara uma worktree por repo da task. |
| `ag check [task]` | gates automatizados | exige árvore limpa. Roda os gates aplicáveis por ordem e para na primeira falha. Grava a evidência e marca `verificada` quando passa. |
| `ag review [task]` | revisores independentes (skill `review`) | exige check verde do código atual. Os revisores devolvem vereditos em JSON. Marca `revisada` quando aprovam; com `Aceite: automático` e tudo limpo, já faz o merge (veja abaixo). |
| `ag accept [task]` | você | mostra o roteiro e a evidência. Quando configurado, abre uma aba no Herdr para subir o app ou mostra o comando de início. |
| `ag accept [task] --ok` ou `--reject "<motivo>"` | você | registra seu aceite ou devolve a task com o motivo para correção, e fecha a aba do app de aceite (libera as portas). |
| `ag merge [task]` | Git | após o aceite, faz rebase, roda os gates da worktree principal da task se sua base mudou, avança a base local, remove as worktrees e as branches da task e aponta as lições em Retomada. Se o rebase pedir `ag check`, um check verde sobre o mesmo código que você aceitou mantém o aceite. |

Use `projeto/T-NNN` de qualquer diretório, `T-NNN` dentro de um repo do projeto ou omita o identificador dentro da worktree da task onde o argumento é opcional. Faça commits pequenos antes do check. Os logs ficam em `.ag/runs/<task>/` na worktree.

O tamanho define a profundidade do ciclo.

- **P (correção)** usa os mesmos comandos com um brief de poucas linhas; o aceite é pela evidência, sem roteiro.
- **M (task)** segue o ciclo completo.
- **G (épico)** reúne objetivo, decisões e pesquisa e vira tasks M. Com tasks no espaço pessoal, rode `ag epic start projeto/T-NNN`: o ag cria uma branch e uma worktree de integração em cada repo indicado no épico. Vincule as filhas com `Épico: T-NNN` e execute-as normalmente; cada merge avança a branch do épico, não a base. Depois que todas concluírem, execute check, review, aceite e merge do próprio épico. Filhas devem pertencer ao mesmo projeto e usar apenas repos declarados pelo épico; épicos entre projetos ou com tasks no repo ainda não são suportados. Uma dependência só é satisfeita por task concluída; use `projeto/T-NNN` entre projetos.

Para tasks independentes, configure `base: develop` ou `base: main` no adaptador de cada repositório. Uma task com vários repos usa a base de cada um; o merge entre repositórios não é uma operação Git atômica. Se um avanço falhar depois de outro, o `ag` preserva as worktrees e informa como retomar.

No modo `pr`, o ag prepara um PR por repositório. Após `ag merge <task> --push`, o status fica `aguardando PR`; depois que todos forem mergeados no GitHub, `ag sync-pr <task>` confirma destinos e commits antes de concluir. Esse modo exige tasks no espaço pessoal e não faz push sem `--push` explícito.
- **Investigação** (`Tipo: investigação`, para spike ou bug sem causa conhecida): o entregável é a seção `## Relatório` da task (causa, evidência, opções, recomendação), sem código de produção. O check confere o relatório e que nada fora da task mudou; o ciclo termina no seu aceite, e a correção vira uma task nova.

Marque **risco alto** quando a task tocar dinheiro, autenticação, dados de clientes, migração, LGPD ou o assistente de IA.

Em `agents.yaml`, `review.second_opinion` aciona dois revisores em paralelo para risco alto ou tamanho G por padrão. O limite padrão é de duas rodadas. Após correções, faça commit e repita `ag check` → `ag review`. Quando as rodadas se esgotam, a próxima tentativa registra uma decisão em Pendências; se você decidir aceitar o risco com correções, `ag review <task> --extra` roda mais uma rodada só sobre o que mudou desde a última.

**Merge sem você.** Uma task com `Aceite: automático` (o planejador propõe só dentro de `auto_merge` em `~/.agent-setup/agents.yaml`: risco baixo, P ou M, sem migração; você veta trocando para `humano`) faz o merge sozinha quando os gates passam, **dois** revisores aprovam sem achados e todo critério tem evidência. Se qualquer condição falhar, cai no seu aceite normal. O quadro lista as auto-mergeadas das últimas 24h com os commits, para o capitão reverter se você pedir.

## 3. Comandos disponíveis hoje

- `ag doctor` confere ferramentas, harnesses, skills, projetos e acessos. Avisa se falta o adaptador `.ag/project.yaml`.
- `ag setup` (ou `./install.sh`): instala e atualiza tudo, de forma idempotente. Nada é apagado: o que estava no caminho vai para `~/.agent-setup/backups/<data>`.
- `ag help` lista os comandos e suas opções.
- `ag board [projeto]` é o quadro do capitão: decisões suas, aceites, acessos, o que roda (agente e tempo), bloqueadas, prontas com dependências e anomalias.
- `ag ui` abre o quadro local (`http://127.0.0.1:4317`): tasks, pipeline, arquivos, evidências e histórico. É possível enviar pedidos e auditorias e registrar aceite ou recusa no ciclo; o captain é avisado quando estiver disponível. A evidência abre em `localhost` (outra origem), separada das ações. Abas de planejadores e implementadores criadas pelo `ag` são acompanhadas no Herdr e fechadas após pararem e registrarem uma retomada; o acompanhamento também funciona com o quadro fechado por até oito horas. Ctrl+C encerra o quadro.
- `ag clean` lista o que o ciclo deixou para trás (worktrees de tasks concluídas, branches já mergeadas, locks órfãos, bancos descartáveis do projeto e a evidência pesada (vídeos, capturas, relatórios) de tasks concluídas há mais de `retention.evidence_days`, padrão 90, mantendo resumo e SQL), com o espaço que liberaria; só remove com `ag clean --apply`.
- `ag security [projeto]` varre a base de cada repo e alerta só o que é novo desde a última varredura (segredos, vulnerabilidades recém-divulgadas, padrões OWASP); achado novo vira uma task de risco alto com decisão sua.
- `ag schedule --install` liga os dois loops no macOS: `ag security` todo dia às 3h e o relatório de limpeza às segundas (o quadro mostra). `--remove` desliga.
- `ag eval [harness...]`: antes de trocar o modelo, o foco ou o harness de um revisor, reaplica a avaliação pessoal configurada em `~/.agent-setup/evals/` e mede quantos problemas cada revisor encontra. Sem argumento, roda cada papel de revisor como está em `~/.agent-setup/agents.yaml` (dois revisores Claude com modelos diferentes contam como dois).
- `mode: pr` no adaptador troca o merge local por um PR preparado (veja *Projeto onde você não pode commitar tasks*). CI e acompanhamento do PR ficam com o time e o GitHub.

**Logins, uma vez por máquina, no terminal** (cada harness usa a sua assinatura):
- `claude` (Claude Max);
- `codex login` (ChatGPT);
- `agy` (Google AI Pro). No primeiro uso, `/config` → desligue *Enable Telemetry* se não quiser compartilhar as conversas;
- `pi` e depois `/login` → ChatGPT (opcional; o Pi está fora dos papéis).

## 4. Trocar modelo, harness ou projeto

- **Modelo ou harness de um papel:** uma linha em `~/.agent-setup/agents.yaml` (`roles:`). De preferência, revisor de família diferente do implementador. Onde só há um harness (no trabalho, só Claude), use modelos diferentes e um `focus` por revisor (por exemplo `focus: segurança e dados` e `focus: UX e erros`); o `ag doctor` avisa quando harness e modelo se repetem, e `ag eval` mede.
- **Harness novo:** uma entrada em `harnesses:` (binário, pastas de instruções e de skills e, para revisar, o comando `review` só leitura), depois `ag setup`. Antes de pô-lo como revisor, rode `ag eval <harness>`.
- **Projeto novo.** Cadastre chave, casa, repos, limite e acessos em `~/.agent-setup/projects.yaml`. Na casa do projeto, copie [o adaptador comentado](templates/project.yaml) para `.ag/project.yaml`, ajuste os gates e ignore `/.ag/runs/` no Git. Rode `ag doctor`.
- **Projeto onde você não pode commitar tasks** (trabalho, open source): guarde o adaptador fora do repo (`adapter: ~/.agent-setup/adapters/<projeto>.yaml` em `~/.agent-setup/projects.yaml`) com `tasks_store: external` e `mode: pr`. Com vários repos de stacks diferentes, cada um aponta para o seu (`repos: { api: { path: ~/work/api, adapter: ~/.agent-setup/adapters/work-api.yaml } }`). As tasks ficam em `~/.agent-setup/tasks/<projeto>/`, uma por task mesmo quando ela toca vários repos; nada do ciclo entra no histórico do repo (o `.ag/runs` vai para o exclude local do Git) e o campo `Ticket:` liga a task ao Jira ou à issue. No fim, `ag merge` prepara o PR com o corpo tirado da task, só com os commits da task (commits locais da base que nunca foram publicados ficam de fora), e a task segue em `aceite`; `ag merge --push` envia a branch, abre o PR com o `gh` e marca `concluída`.
- **Skill nova:** global em `skills/<nome>/SKILL.md`; de um projeto em `<repo>/.agents/skills/<nome>/SKILL.md`. Depois, `ag setup`.

## 5. Onde mora cada coisa

| O quê | Onde | Quem lê |
| --- | --- | --- |
| Seus padrões fixos | `~/.agent-setup/AGENTS.md`, linkado no arquivo global de cada harness | todo agente, em todo projeto |
| Skills do ciclo | `skills/`, linkadas na pasta de cada harness | todo agente |
| Regras do projeto | `AGENTS.md` na raiz do repo e por área | todo harness lê o da raiz sozinho; a raiz manda ler o da área |
| Skills do projeto | `<repo>/.agents/skills/` | Codex, Antigravity, Pi e OpenCode leem direto; o Claude, pelos links em `.claude/skills/` que o `ag setup` cria |
| Memória | tasks, ADRs e as lições no `AGENTS.md` | o próximo agente, em qualquer harness |

O código e as regras do projeto são versionados no próprio repo; tasks externas e suas alterações ficam no Git do espaço pessoal. Não usamos RAG nem memória de fornecedor como fonte de verdade.

## Instalar numa máquina nova

Clone a ferramenta, rode `./install.sh`, `ag onboard` e `ag doctor`. O assistente apresenta o projeto, harness e testes antes de gravar; não altera o repositório do projeto. É possível configurar manualmente `~/.agent-setup/projects.yaml` e os adaptadores. Confira e versione as mudanças no espaço pessoal. O espaço é um Git local separado por máquina; adicione remote privado apenas se permitido. Para um repo de trabalho, configure `mode: pr` no adaptador pessoal, respeitando a política da empresa. O código da ferramenta recebe atualizações por `git pull`; rode `ag setup` quando houver novos harnesses ou skills. Para migrar tasks já versionadas, feche as worktrees e rode `ag migrate-tasks <projeto>`.

## Estudar com o captain

Converse com o captain no terminal sobre um épico ou uma task; use perguntas à vontade. Para investigação focada, ele pode iniciar `ag research projeto/T-NNN "pergunta"` em outro agente e continuar a conversa. Ao consolidar um entendimento, ele mantém notas em `~/.agent-setup/research/<projeto>/T-NNN/`, versionadas no Git do espaço. A aba Pesquisa da task no `ag ui` mostra os arquivos Markdown e HTML; o HTML abre isolado e sem scripts. Diga qual épico ou task é o assunto quando não estiver claro. O quadro pode ficar aberto enquanto a conversa continua.

## Posse do captain e das tasks

No Herdr, o captain usa `ag captain claim` antes de coordenar e `ag captain release` ao encerrar. Um escritor adquire `ag task-lock projeto/T-NNN claim` antes de alterar a task e libera com `ag task-lock projeto/T-NNN release` após registrar a retomada. `status` mostra o proprietário. Uma sessão só é substituída automaticamente quando o painel anterior não existe mais no mesmo Herdr; outra instância ou painel ainda existente exige verificação humana. O `ag` recusa operações de escrita de outras sessões enquanto houver posse. Com um captain registrado, comandos de coordenação (`ag new`, `ag run`, `ag research`) em outra aba são recusados porque o sistema não consegue distinguir um humano de outro agente com segurança; use a UI autenticada para os pedidos do humano. Edições diretas fora do `ag` dependem da cooperação dos agentes.

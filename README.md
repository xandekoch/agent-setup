# agent-setup

Workflow agêntico pessoal: um ciclo só por task (`new → run → check → review → accept → merge`), qualquer harness (Claude Code, Codex, Antigravity, Pi, OpenCode) e qualquer modelo. Operação: [TUTORIAL.md](TUTORIAL.md).

## Instalar

```sh
git clone https://github.com/xandekoch/agent-setup.git
cd agent-setup
./install.sh
ag init
ag onboard
ag doctor
```

## Peças

| Arquivo | Papel |
| --- | --- |
| `agents.yaml` | harnesses (como chamar e onde cada um lê instruções e skills) e papéis (harness + modelo de cada passo) |
| `~/.agent-setup/projects.yaml` | portfólio: projetos, casa do backlog, repos, limites e acessos |
| `~/.agent-setup/AGENTS.md` | padrões pessoais que todo agente lê |
| `skills/` | `brief`, `implement`, `review` (com checklists de segurança, UX e NFR), `captain` |
| `templates/task.md` | a espinha do ciclo: o arquivo da task |
| `templates/project.yaml` | modelo de adaptador para os gates e o aceite de cada projeto |
| `bin/ag` + `lib/` | a CLI (Node, uma dependência: `yaml`) |
| `harness/` | política só leitura do Antigravity nas revisões headless |
| `~/.agent-setup/evals/` | avaliações pessoais (`ag eval`) |

## Decisões do setup

- O ciclo local roda os gates e chama os revisores diretamente. O `ag setup` instala o **no-mistakes** do commit auditado `21e8997`, reservado para o futuro modo GitHub com PR e CI.
- **Segunda opinião.** O revisor principal roda sempre. A política `review.second_opinion` em `agents.yaml` chama o segundo em paralelo quando o risco ou o tamanho coincide. O padrão usa Codex e acrescenta Antigravity para risco alto ou tamanho G.
- **Herdr** para painéis, worktrees e estado dos agentes.
- **Fora de propósito:** recursos exclusivos de um harness como núcleo, revisões pagas, personas separadas, perfis de workflow, RAG.

O clone é a ferramenta compartilhável; `~/.agent-setup` é um repositório Git local separado, por máquina. Tasks e configurações pessoais ficam ali. Um remote privado é opcional e deve respeitar as regras da empresa; nenhum push é automático. `ag init` preserva arquivos existentes; `ag doctor` verifica a versão do formato. Para migrar tasks de um projeto, feche suas worktrees e rode `ag migrate-tasks <projeto>`.

`ag onboard` apresenta uma configuração para um projeto Git e pede confirmação antes de gravar. Ele pode cadastrar um harness instalado e um comando de testes; se o repositório já tiver `.ag/project.yaml`, usa esse adaptador sem modificá-lo. Confira o adaptador e versione suas alterações no espaço pessoal. A instalação inicial usa Homebrew; autenticação dos harnesses e configuração específica de cada projeto continuam sendo necessárias.

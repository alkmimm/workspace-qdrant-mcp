# 02 - Configuração Claude Desktop e Codex

## Estratégia recomendada

Use o stack Docker como backend padrão do fork. O daemon, a indexação e o MCP ficam containerizados; o Codex fala com o MCP HTTP do stack em `http://localhost:6335/mcp`. O Claude Desktop pode continuar no perfil STDIO local enquanto você ainda não migrou esse cliente.

Esse caminho também suporta FastEmbed, mas dentro do `memexd` do Docker. O fluxo local FastEmbed continua disponível como alternativa explícita.

Motivos:

- Menos dependência de um daemon local no host.
- O Codex não depende de um processo MCP local; ele fala direto com o container HTTP.
- O caminho padrão já sai pronto com `make -f Makefile.win apply-config`.
- O fluxo FastEmbed local fica disponível só como alternativa explícita.

## Gerar configs

Para apenas gerar arquivos em `generated/`:

```powershell
make -f Makefile.win config
```

Para aplicar diretamente em Claude Desktop e Codex:

```powershell
make -f Makefile.win apply-config
```

Se você realmente quiser o fluxo local FastEmbed + gRPC, use:

```powershell
make -f Makefile.win apply-config-fastembed
```

Por padrão, os destinos são:

```text
%APPDATA%\Claude\claude_desktop_config.json
%USERPROFILE%\.codex\config.toml
```

## Claude Desktop

Exemplo:

```json
{
  "mcpServers": {
    "workspace-qdrant": {
      "command": "node",
      "args": [
        "C:/dev/workspace-qdrant-mcp/src/typescript/mcp-server/dist/index.js"
      ],
      "env": {
        "QDRANT_URL": "http://localhost:6333",
        "WQM_DAEMON_ENDPOINT": "http://localhost:50051"
      }
    }
  }
}
```

Esse é o perfil padrão do fork para o stack Docker. Só troque para `http://localhost:55151` se você estiver usando o fluxo local FastEmbed.

Depois de alterar, reinicie o Claude Desktop.

### Cliente no Windows não conecta (timeout no handshake)

Sintoma: o cliente no Windows estoura o tempo de conexão (`CONNECT_TIMEOUT`, `mcp-remote` parado em "Connecting to remote server"), mas o mesmo endereço funciona de dentro do WSL. A causa observada é um antivírus que inspeciona o tráfego HTTP de caminhos terminados em `/mcp` (Norton, 2026-09/10). Ele corrompe respostas que trazem `Content-Length`: remove o cabeçalho e declara `Transfer-Encoding: chunked` sem reformatar o corpo.

O servidor envia toda resposta do MCP em `chunked`, formato que esse filtro deixa passar. Para confirmar o diagnóstico, rode no Windows e no WSL:

```bash
curl -s -o /dev/null -w "%{http_code} exit=%{exitcode}\n" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "Authorization: Bearer <token>" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' http://localhost:6335/mcp
```

- `exit=56` só no Windows significa que a resposta foi corrompida no caminho.
- Se o problema persistir com um servidor atualizado, crie no antivírus uma exceção para `localhost:6335`.

### Chamadas travam depois de reiniciar o MCP

Sintoma: depois de um `make redeploy` ou de um reinício do `wqm-mcp`, a busca feita na conversa principal do Claude Desktop não responde e só termina no tempo limite do cliente (30 minutos, em 2026-12). Repetir a chamada não resolve. Um subagente pode responder normalmente, porque usa outra conexão.

A causa é um `mcp-remote` antigo. Ele continua usando a sessão que o servidor já não conhece, recebe `404 Session not found` e só anota o erro no próprio log. O 0.1.38 tem o defeito; o 0.18.3 refaz a sessão sozinho. Para corrigir no Windows:

1. Confira a versão:

   ```powershell
   npm ls -g mcp-remote
   ```

2. Instale a 0.18.3 ou mais nova:

   ```powershell
   npm install -g mcp-remote@0.18.3
   ```

3. Feche e reabra o Claude Desktop. O processo que já estava aberto continua na versão antiga.

`apply-config-claude-http` e `register-mcp-client.py --transport mcp-remote` recusam uma versão mais antiga que a mínima.

## Codex

Codex usa `config.toml`. Exemplo:

```toml
[projects.'\\wsl.localhost\Ubuntu-24.04\home\dev\repos\workspace-qdrant-mcp']
trust_level = "trusted"

[mcp_servers.workspace-qdrant]
url = "http://localhost:6335/mcp"
bearer_token_env_var = "MCP_HTTP_TOKEN"
startup_timeout_sec = 20
tool_timeout_sec = 120
required = true
enabled_tools = ["search", "retrieve", "grep", "list", "store", "scratchpad", "rules", "workspace_index", "graph", "help", "read_log"]
```

No Windows/WSL, o `apply-config` também registra o projeto como trusted nas
formas de caminho que o Codex pode receber (`\\wsl.localhost\...`, `\\?\UNC\...`
e `/home/...`). Sem isso, o MCP pode aparecer configurado, mas o Codex pode
ignorar camadas locais do projeto por não reconhecer o caminho como confiável.

Use o mesmo valor de `MCP_HTTP_TOKEN` que você colocou em `docker/.env` para o stack Docker.
No Windows, deixe `MCP_HTTP_TOKEN` disponível no ambiente antes de abrir o Codex, ou inicie o Codex a partir de um shell onde esse env var já esteja exportado.
Se quiser evitar export manual, use `make -f Makefile.win codex-open` ou `.\scripts\windows\start-codex.ps1`; ambos leem `docker\.env` e exportam `MCP_HTTP_TOKEN` antes de abrir o Codex.

No fluxo local FastEmbed, `apply-config-fastembed` gera o perfil stdio tradicional e usa `WQM_DAEMON_ENDPOINT = "http://localhost:55151"`.

Use `/mcp` no TUI do Codex para ver servidores ativos.

## Tool allowlist inicial

Recomendado:

```text
search,retrieve,grep,list,store,rules
```

Só habilite `embedding` depois de validar:

- daemon saudável;
- latência aceitável;
- uso de CPU sob controle;
- sem duplicação de ferramentas no cliente.

## Instruções para agentes

Copie o conteúdo de:

```text
templates/fork-kit/AGENTS_WORKSPACE_QDRANT.md
templates/fork-kit/CLAUDE_WORKSPACE_QDRANT.md
```

para os arquivos de instrução dos seus projetos, ajustando o tom conforme necessário.

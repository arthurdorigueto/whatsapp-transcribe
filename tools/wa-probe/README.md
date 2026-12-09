# wa-probe — sonda de estrutura do WhatsApp Web

`probe.js` é um trecho de JavaScript que você cola no console do navegador com o WhatsApp Web aberto. Ele
responde, no **seu** navegador, quais premissas de `docs/research/whatsapp-web.md` valem hoje: se os módulos
internos estão acessíveis, se o banco local é legível, se existem áudios fora da tela, como os ids aparecem no
DOM, se o view-once é identificável e assim por diante.

Ele **não** transcreve nada, **não** reproduz áudio, **não** clica em nada e **não** envia nada para lugar
nenhum. O que ele imprime são apenas resultados por estratégia: tamanho em bytes, contagem de itens e, quando
falha, o nome da classe do erro com uma mensagem higienizada (dígitos, ids, urls e base64 removidos) — nunca
texto de mensagem, nome, número de telefone, id, chave de mídia ou conteúdo.

A v3 **baixa um** áudio de voz não view-once (o primeiro disponível) para testar as estratégias de download.
Isso pode marcar a mensagem como "baixada" no servidor; **não** a marca como "ouvida" (isso só acontece ao
reproduzir). Se não quiser nem isso, não rode a v3.

## Como rodar

1. Abra <https://web.whatsapp.com> e espere a lista de conversas carregar.
2. Abra **uma conversa que tenha mensagens de voz** (de preferência uma com bastante histórico).
3. Abra o console do navegador:
   - **Chrome / Edge / Brave:** `Ctrl+Shift+J` (Linux/Windows) ou `Cmd+Option+J` (macOS) → aba **Console**.
   - **Firefox:** `Ctrl+Shift+K` (Linux/Windows) ou `Cmd+Option+K` (macOS).
   - Se aparecer um aviso do tipo "Cole apenas código em que você confia", digite `allow pasting` e Enter —
     isso é só o navegador se protegendo de golpes; este arquivo você pode ler inteiro antes.
4. Abra `tools/wa-probe/probe.js` em um editor de texto, selecione **tudo** (`Ctrl+A` / `Cmd+A`), copie
   (`Ctrl+C` / `Cmd+C`) e cole no console (`Ctrl+V` / `Cmd+V`).
5. Pressione **Enter** e espere. Leva de 1 a 15 segundos (ele espera os módulos do WhatsApp aparecerem).
6. Você verá poucas linhas `download …` e `enum …` (uma por estratégia), com `ok …` ou `ERR …`.

Se quiser rodar de novo, pressione `↑` (seta para cima) no console e Enter outra vez — o arquivo foi feito
para poder ser colado várias vezes. Se aparecer `[wa-probe] já está rodando`, espere o relatório anterior.

## O que cada linha significa

| Prefixo | Responde |
| --- | --- |
| `loader.*` | O WhatsApp Web expõe o carregador de módulos (`__d` / `importNamespace`) na página? |
| `dom.*` | Quantas linhas e bolhas de áudio estão renderizadas, se o `data-id` vem completo ou só o hash, se existe `[data-pre-plain-text]`, barra de progresso, botão de play, ícone de view-once, `<audio>` com `blob:` e se aparece o aviso de "use o WhatsApp no seu telefone para ver mensagens anteriores". |
| `idb.*` | O banco IndexedDB `model-storage` existe e tem o store `message`? Quantos registros? Quais **campos** cada registro tem (só os nomes, nunca os valores)? |
| `módulo …` | Cada módulo interno que a abordagem principal usa foi encontrado, **quantos e quais exports** ele tem (nomes, nunca valores) e, se o módulo vier embrulhado, os nomes atrás de `default`. |
| `coleção Chat/Msg` | As coleções de conversas e mensagens estão acessíveis, e a conversa ativa foi resolvida. |
| `msgs carregadas` | Quantas mensagens estão na memória do aplicativo para essa conversa. |
| `áudio …` | Quantos áudios (voz, arquivo de áudio, documento de áudio), quantos são view-once, quantos já têm o blob em memória e quantos podem ser baixados. |
| `coleção de conversas/mensagens` | De onde vieram as coleções (`WAWebCollections.default.ChatCollection`, `WAWebChatStore`, …). `importNamespace` embrulha o módulo como `{ default: exports }`; se aparecer `não resolvida`, o resto não roda. |
| `conversa ativa resolvida` | `getActive()` funcionou, ou caímos no "chat com mais msgs carregadas". |
| `data-id do DOM ⊂ msg.id.id` | Se todo hash curto do DOM existe em `msg.id.id` (`true` ou `n/m casaram`). É a medida que decide como mapear bolha → mensagem. |
| `msgFindMedia …` | A busca no banco local **roda de verdade** na conversa aberta: forma da resposta, quantos itens, quantos áudios (com e sem view-once), quantos ids já estavam carregados e quantos áudios existem **fora** da janela do DOM. A linha `virtualização confirmada` é a mais importante: `true` significa que o DOM sozinho nunca basta. |

`value` pode ser `true`/`false`, um número, `ok (N exports)`, `ausente` ou um texto curto de motivo
(`timeout`, `blocked`, `open_error`…). Nada disso identifica você.

## Download de teste (v3)

A v3 sempre testa as cinco estratégias num único áudio não view-once. Cada linha `download …` traz
`ok N bytes` ou `ERR Classe: mensagem higienizada`. Nenhum conteúdo, id, nome ou chave é impresso.
Observação: baixar um áudio pode marcar a mensagem como "baixada" no servidor; se a mensagem for de voz,
**não** a marca como "ouvida" (isso só acontece ao reproduzir).

## Se algo der errado

- **`[wa-probe] falhou antes de terminar: …`** — copie a mensagem; normalmente significa que o WhatsApp
  ainda não terminou de carregar. Recarregue a página, espere a conversa abrir e tente de novo.
- **Nada aparece** — confira se o console está filtrado (dropdown "Default levels" precisa incluir `Info`/
  `Verbose`), e se você colou com o foco na conversa certa.
- **Apareceu um aviso de erro do próprio WhatsApp** — recarregue a página. A sonda desliga o `ErrorGuard`
  antes de pedir os módulos, mas versões novas do WhatsApp podem mudar isso.
- **`idb.*` falhou com `blocked`** — outra aba do WhatsApp Web está aberta; feche as outras abas e repita.
- **`coleção de conversas = não resolvida`** — o build mudou os nomes. Rode de novo e guarde a linha
  `módulo WAWebCollections = …` (ela lista os exports reais); é isso que precisamos para corrigir o
  caminho de resolução. As linhas `msgFindMedia …` ficam de fora nesse caso, de propósito.

## O que mudou na v3

- **Testa o download de verdade, estratégia por estratégia**, num único áudio não view-once: `lru`
  (`LruMediaStore.get(filehash)`), `mem` (`InMemoryMediaBlobCache.get(filehash)`),
  `mediaObject` (`mediaObject.mediaBlob.forceToBlob()`), `downloadMedia` (com rechecagem de cache) e
  `manager` (`WAWebDownloadManager.downloadAndMaybeDecrypt`). Cada linha diz `ok N bytes` ou
  `ERR Classe: mensagem higienizada`, então dá para ver qual caminho funciona no build atual.
- **Testa cada enumeração**: `chat.msgs` (carregadas), `Msg.getModelsArray`, `msgFindByDirection`
  (paginado, inclui mensagens que a conversa nunca carregou) e `msgFindMedia`. Cada linha diz quantos
  itens e quantos áudios vieram.
- **Não depende de `msg.id._serialized`** em lugar nenhum; os ids são montados a partir de
  `id.id`/`id.remote`/`id.fromMe`.
- Saída curta (cerca de 12 linhas) e `window.__waProbeReport` com o mesmo conteúdo para copiar.
- Remove o `__waProbeOptions`: o teste de download agora é o padrão.

## O que mudou na v2

- **Resolve as coleções de verdade**: segue a cadeia `default` (`{ default: exports }`), tenta
  `WAWebChatStore`/`WAWebMsgStore` e `WAWebCollections` → `ChatCollection`/`MsgCollection`, e só aceita
  o que responde `getModelsArray()`/`get()`.
- **Imprime os nomes dos exports** de cada módulo (só nomes, nada de valores) para conferir a forma
  real das APIs.
- **Executa `msgFindMedia`** na conversa aberta e conta o que voltou, inclusive os áudios fora do DOM e
  a sobreposição de ids com o que já está carregado.
- **Compara o `data-id` do DOM com `msg.id.id`** (`n/m casaram`), em vez de supor que o DOM traz o id
  serializado.
- Tem sempre um plano B para achar a conversa ativa (`Chat.getActive()` → chat com mais mensagens
  carregadas → `remote` da primeira mensagem), então uma API ausente não zera o relatório.

## O que fazer com o resultado

Rode a sonda em pelo menos duas conversas (uma com histórico longo, outra nova) e guarde o relatório. Se
alguma linha `download …` vier `ok`, essa é a estratégia que o adaptador deve tentar primeiro. Se **todas**
vierem `ERR`, o build mudou o caminho de mídia; se `enum msgFindByDirection` vier `ERR`/`indisponível`, a
busca no banco local mudou e o plano B (hook de `URL.createObjectURL`, §6 do documento) passa a ser o
principal.

O JSON não contém dados pessoais — pode ser anexado a um relatório de bug sem risco.
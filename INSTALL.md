# Instalação no Chrome

Extensão que transcreve as mensagens de voz do WhatsApp Web **no seu computador**.
O áudio nunca é enviado para nenhum servidor: o modelo roda dentro do navegador.

Este guia é para quem vai instalar e usar a extensão. O caminho mais simples é baixar a
extensão pronta de uma release (seção 2); compilar do código-fonte é opcional.
Para o **Firefox** (extensão assinada pela Mozilla, instalação permanente), veja a seção 10.

---

## 1. Antes de começar

| Item | Necessário |
| --- | --- |
| Navegador | Chrome (ou outro Chromium) **116 ou mais novo** |
| Espaço em disco | ~600 MB para o modelo, mais ~1 GB livre para o navegador trabalhar |
| Memória | ~700 MB livres enquanto transcreve |
| Sistema | macOS com Apple Silicon (foi o único testado); Windows e Linux devem funcionar, mas não foram testados |

A extensão pede estas permissões, e só estas:

- `storage` / `unlimitedStorage` — guardar as suas preferências, o histórico e os modelos baixados;
- `offscreen` — a página invisível onde o download e o motor rodam (exclusivo do Chrome);
- acesso a `web.whatsapp.com` — para achar as mensagens de voz na página;
- acesso a `huggingface.co`, `*.hf.co` e `cdn.jsdelivr.net` — só para baixar o modelo e a lista de modelos.

Não há telemetria, analytics, servidor próprio nem código vindo de CDN.

## 2. Obter a extensão

### 2a. Baixar uma release (recomendado)

1. Na página de **Releases** do projeto, baixe `whatsapp-transcribe-chrome-vX.Y.Z.zip`
   (e, se quiser conferir a integridade, o `.sha256` correspondente:
   `shasum -a 256 -c whatsapp-transcribe-chrome-vX.Y.Z.zip.sha256`).
2. Descompacte numa pasta **que você vai manter**: o Chrome carrega a extensão direto
   dela, então apagar ou mover a pasta depois desinstala a extensão.
3. Pule para a seção 3 e, no passo "Carregar sem compactação", escolha essa pasta (a
   que contém o `manifest.json`).

### 2b. Compilar a partir do código-fonte

No terminal, dentro da pasta do projeto:

```bash
npm ci               # só na primeira vez
npm run build:chrome
```

A primeira execução compila o motor de transcrição (transcribe.cpp) para WebAssembly.
Isso baixa ~2,2 GB de ferramentas para `.cache/engine-wasm/` e demora vários minutos;
as compilações seguintes reaproveitam tudo e levam segundos.

Para reaproveitar uma pasta de cache já existente em outro lugar:

```bash
TRANSCRIBE_WASM_CACHE=/caminho/para/.cache/engine-wasm npm run build:chrome
```

No fim, a extensão pronta está em:

```
apps/extension/.output/chrome-mv3
```

Para gerar também a versão do Firefox: `npm run build` (saída em
`apps/extension/.output/firefox-mv2`, uma extensão MV2 com página de fundo persistente; veja a seção 8).

## 3. Carregar no Chrome

1. Abra `chrome://extensions`.
2. Ligue o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação** (*Load unpacked*).
4. Escolha a pasta `apps/extension/.output/chrome-mv3` (a que tem o `manifest.json` dentro).
5. Opcional: clique no ícone de peça de quebra-cabeça e fixe **Local Transcribe for WhatsApp Web** na barra.

Se o Chrome reclamar de "extensão em modo de desenvolvedor" ao abrir o navegador, é
esperado: a extensão não vem da Chrome Web Store.

### O identificador da extensão é fixo

A extensão tem sempre o **mesmo identificador**, não importa de qual pasta você a
carregou:

```
mgijoacjmcafoegcfobglbaagbefjmoh
```

Isso importa porque o modelo baixado (~500 MB) fica guardado por extensão. Sem id fixo,
mover ou recarregar a pasta de instalação cria uma extensão "nova" e o download tem de
ser feito de novo. O id vem da chave pública gravada em
`apps/extension/lib/manifest-key.ts`, que o `wxt.config.ts` copia para o `key` do
manifesto do Chrome.

- A chave **privada** correspondente fica em `keys/extension-private.pem` (permissão
  `0600`, ignorada pelo git, nunca versionada).
- `npm run extension-key` mostra o id e confere se a chave privada local combina com a
  pública versionada.
- `npm run extension-key -- --generate` cria um par novo **se ainda não existir**. Trocar
  a chave muda o id e faz toda instalação existente perder os modelos baixados; por isso
  o script só sobrescreve com `--force` explícito.

O Firefox não usa esse `key`: o id dele vem de `browser_specific_settings.gecko.id`
(`whatsapp-transcribe@local-transcribe.invalid`).

## 4. Baixar o modelo

O modelo é a única coisa que a extensão baixa da internet, e só quando você manda.

1. Clique no ícone da extensão. Tudo acontece nessa janelinha (não há página separada).
2. Na primeira vez, acima das abas aparece o cartão **Modelo recomendado**
   (**Cohere Transcribe 2 Nano**, quantização `Q8_0`, ~504 MB). Clique em **Baixar**.
3. Acompanhe a barra de progresso (dá para **Cancelar**). Pode fechar a janelinha: o
   download continua em segundo plano e, ao reabrir, o estado aparece na hora.
4. Quando termina, o cartão some e o modelo passa a ser o modelo em uso, com a
   transcrição automática ligada. Para ter mais de um, baixe outro na aba **Modelos**;
   com dois ou mais instalados aparece **Usar este modelo** para escolher.

Modelos alternativos com bom resultado em português: **Parakeet TDT 0.6B v3** e
**Whisper Base** (mais leve). O download vai para o armazenamento do navegador, não
para uma pasta comum do sistema.

## 5. Usar no WhatsApp Web

1. Abra <https://web.whatsapp.com> e entre na sua conta, como sempre.
2. Em cada mensagem de voz aparece um botão **Transcrever**.
3. Na primeira vez o WhatsApp não sabe quem está clicando, então a extensão pergunta:
   clique em **Transcrever mesmo assim**. A partir daí basta um clique.
4. A transcrição aparece logo abaixo do áudio, com **Copiar**, **Mostrar mais**
   (quando o texto é longo) e **Tentar novamente** se algo falhar.

Ajustes úteis na aba **Configurações**:

- **Idioma** — deixe em *Detectar automaticamente* ou fixe *Português* para ganhar precisão;
- **Transcrever automaticamente** — ligado por padrão; ligado, as mensagens de voz da
  conversa aberta são transcritas ao aparecer;
- **Todas as conversas** — ligado por padrão: a extensão lê a lista de conversas do WhatsApp Web
  e baixa os áudios de todas elas (dentro da janela de tempo) em segundo plano, não só os da
  conversa aberta. Isso baixa muitos áudios pelo WhatsApp Web e pode parecer incomum para o
  WhatsApp; desligue se preferir só a conversa aberta;
- **Manter histórico** — guarda a transcrição mesmo depois de fechar a aba do WhatsApp.

## 6. Exportar

Na aba **Transcrições** (no popup):

- **Copiar** ao lado de uma transcrição copia só aquele texto;
- **Copiar tudo** copia todas as transcrições como texto legível;
- **Baixar** gera um arquivo no formato escolhido em Configurações: `txt`, `srt`, `vtt`,
  `json` ou `md`;
- **Baixar todos os áudios desta conversa** salva os áudios originais para conferência.

## 7. Remover

- **Só o modelo:** aba **Modelos** → **Excluir** no cartão (libera ~500 MB).
- **Só o histórico:** aba **Transcrições** → **Limpar tudo**.
- **A extensão inteira:** `chrome://extensions` → **Remover**. Isso apaga também
  preferências, histórico e modelos baixados.

## 8. Se algo der errado

| Sintoma | O que fazer |
| --- | --- |
| `npm run build:chrome` para com `[stage-wasm] the wasm backend is not built yet` | Falta o motor compilado. Rode `npm run build:chrome` de novo numa máquina com `git`, `cmake` ≥ 3.20, `python3`, `curl` e um compilador C++; ou aponte `TRANSCRIBE_WASM_CACHE` para um cache já compilado |
| `npm run build:chrome` para com `[stage-wasm] wasm build failed with exit code 1` | O build do wasm falhou (normalmente falta de ferramenta). A extensão **não** é gerada nesse estado, de propósito: sem o motor ela quebraria em tempo de execução |
| O botão **Transcrever** não aparece | Recarregue a aba do WhatsApp (F5). Confira em `chrome://extensions` se a extensão está ligada e sem erro; abra o Console (F12) e procure mensagens iniciadas por `[wts]` |
| **Baixar** do modelo falha ou fica parado | Verifique a conexão com `huggingface.co`; clique em Baixar de novo (o download recomeça do zero). Modelos grandes exigem ~600 MB de disco livre |
| "Modelo grande demais para o navegador" | Escolha um modelo menor (Whisper Base, Parakeet) ou feche abas pesadas e tente de novo |
| A transcrição sai errada | Fixe o idioma em Configurações, use o Cohere Transcribe 2 Nano `Q8_0` e aproxime o áudio do microfone. Áudio com música ou ruído atrapalha qualquer modelo |
| O texto some depois de fechar o WhatsApp | Verifique se **Manter histórico** está ligado |

## 9. O que foi de fato testado

Testado de ponta a ponta, com build real (sem simulações), em macOS Apple Silicon:

- Chrome for Testing 159 (Chromium 159), headless, extensão carregada sem compactação,
  build de `apps/extension/.output/chrome-mv3` gerado por `npm run build:chrome`;
- download do **Cohere Transcribe 2 Nano Q8_0** pela própria extensão: 527.797.280 bytes
  (~504 MB) em **35 s**;
- transcrição de um clipe de **10,8 s** em português: **2,2–2,4 s** de inferência
  (**5,0 s** e **4,3 s** de ponta a ponta, incluindo cliques e renderização),
  com ~638 MB de memória do WebAssembly;
- `npm run typecheck`, `npm test` (235 testes nas bibliotecas, 53 na extensão) e
  `npm run build` passando;
- id fixo: a mesma build carregada de `/tmp/idA/ext` e de `/tmp/idB/outra-pasta` gera o
  id `mgijoacjmcafoegcfobglbaagbefjmoh` nos dois casos; com o campo `key` removido do
  manifesto, as duas pastas geram ids diferentes (`mfdkfpdnamoheimeknpghchmkcecgaga` e
  `lclklmpknnnmkmmahfohembcnidbgpee`) — que é exatamente o problema que o `key` resolve.

**Não testado** — trate como não verificado:

- Firefox no WhatsApp Web de verdade (só foi testado numa página local que imita o WhatsApp,
  com o motor real; veja a seção 10 e `docs/research/firefox-e2e.md`);
- Windows e Linux;
- o WhatsApp Web de verdade: os testes usaram uma página local que imita as mensagens de
  voz, com o mesmo formato de áudio (Opus/OGG) copiado do WhatsApp;
- modelos grandes (Whisper Medium/Large) e quantizações diferentes de `Q8_0`/`Q4_K_M`;
- transcrição automática, exportação `srt`/`vtt`/`json`/`md` e o download em massa de
  áudios no navegador (esses caminhos têm teste automatizado, mas não foram clicados à mão).

---

## 10. Firefox

A release traz `whatsapp-transcribe-firefox-vX.Y.Z.xpi` (e o `.sha256`), **assinado pela
Mozilla**: a instalação é permanente e exige o Firefox 128 ou mais recente.

1. Baixe o `.xpi` na página de **Releases** (e, se quiser, confira com o `.sha256`).
2. Abra o arquivo com o Firefox (ou arraste-o para uma janela do Firefox).
3. Confirme em **Adicionar**.
4. Abra <https://web.whatsapp.com>, use o botão da extensão na barra para baixar o modelo e
   depois o botão **Transcrever** nas mensagens de voz, como no Chrome.

O `.zip` do Firefox com o mesmo nome é a versão **sem assinatura**, só para quem quer carregar
de forma temporária: abra `about:debugging#/runtime/this-firefox`, clique em **Carregar
extensão temporária...** e escolha o zip; ela some ao fechar o Firefox. O
`whatsapp-transcribe-source-vX.Y.Z.zip` é o código-fonte para os revisores.

Para compilar o Firefox do código-fonte: `npm run build:firefox` (saída em
`apps/extension/.output/firefox-mv2`) ou, para a compilação limpa descrita para os revisores,
`npm run build-for-amo` (veja o `BUILD.md`).

O que foi testado no Firefox: Firefox 162 (headless, macOS Apple Silicon), build MV2 com o
motor real e o modelo baixado pela própria extensão, numa página local que imita o WhatsApp
Web (fila automática, varredura de todas as conversas, descarregamento por ociosidade). O
WhatsApp Web de verdade **não** foi usado no Firefox.

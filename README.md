# Local Transcribe for WhatsApp Web

A browser extension that **transcribes WhatsApp Web voice messages on your own
computer**. The audio and the text never leave your machine: a speech model runs
inside the browser (WebAssembly), and the only network traffic is downloading
the model you choose.

- **Private by design.** No server, no account, no telemetry, no remote code. See [PRIVACY.md](PRIVACY.md).
- **Your choice of model.** The same models and catalog as the [Handy](https://github.com/cjpais/Handy) app (Whisper, Parakeet, Qwen3-ASR, Cohere Transcribe, ...), downloaded from Hugging Face and verified with SHA-256.
- **Native feel.** A "Transcrever" button and the transcript appear inside the voice message bubble, in WhatsApp's own style, in light and dark themes.
- **Automatic queue.** Optionally transcribes the voice notes of the open conversation, one at a time, newest first.
- **Export.** TXT, Markdown, JSON, SRT and VTT.
- **Works offline** once the model is downloaded.

> **Status:** early (`0.x`). Chrome (and other Chromium browsers) and Firefox are supported; Firefox is signed by Mozilla and installs permanently from the `.xpi`.
> The extension UI is in Brazilian Portuguese.

## Download

**[Download the latest release](../../releases/latest)**: get `whatsapp-transcribe-chrome-vX.Y.Z.zip` from the *Assets* list, unzip it into a folder you will keep, then in `chrome://extensions` turn on **Developer mode** and use **Load unpacked**. Step by step in [Install](#install-from-a-release). Requires Chrome 116 or newer.

*Português:* [baixe a versão mais recente](../../releases/latest) e siga o passo a passo em [Como instalar](#português-resumo) ou no [INSTALL.md](INSTALL.md).

## How it works

1. A content script finds the voice messages in WhatsApp Web and adds the inline button and transcript.
2. A small page-side bridge reads the audio of a message through WhatsApp's own in-page data (no network request of its own).
3. The audio is sent to the extension's background, decoded and resampled to 16 kHz mono.
4. The engine ([transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) compiled to WebAssembly) runs in a worker inside an offscreen document, with the model you downloaded.
5. The transcript goes back to the page and is stored locally if history is on.

The design is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Install (from a release)

1. Download `whatsapp-transcribe-chrome-vX.Y.Z.zip` from the [Releases](../../releases) page (and, optionally, check it against the `.sha256` file).
2. Unzip it into a folder you will keep (Chrome loads the extension from that folder, so do not delete or move it afterwards).
3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the unzipped folder (the one that contains `manifest.json`).
4. Open <https://web.whatsapp.com>, use the extension's toolbar button to download the recommended model from the first-run card, then use the **Transcrever** button on any voice message.

Requirements: Chrome 116 or newer (or another Chromium browser), about 600 MB of disk for the recommended model and about 700 MB of free memory while transcribing. More detail in [INSTALL.md](INSTALL.md) (Portuguese).

### Firefox

Requires Firefox 128 or newer. The signed add-on is attached to each release:

1. Download `whatsapp-transcribe-firefox-vX.Y.Z.xpi` from the [Releases](../../releases) page (and, optionally, check it against its `.sha256` file).
2. Open it with Firefox (or drag it onto a Firefox window) and confirm **Add**. The install is permanent.
3. Open <https://web.whatsapp.com> and use the toolbar button as in Chrome.

The `.zip` with the same name is the unsigned build, only for temporary loading through `about:debugging`. `whatsapp-transcribe-source-vX.Y.Z.zip` and [BUILD.md](BUILD.md) are for reviewers: they rebuild the Firefox extension from source with `npm run build-for-amo`.

## Build from source

Requirements: Node.js 22+ and npm. The first build also compiles the WebAssembly engine, which needs `git`, `cmake` 3.20+, `python3` and a C++ toolchain; it downloads about 2.2 GB of tools into `.cache/engine-wasm/` and takes a while. Later builds reuse it.

```bash
npm ci
npm run typecheck
npm test
npm run build:chrome      # output: apps/extension/.output/chrome-mv3
npm run build             # Chrome and Firefox (Firefox output: apps/extension/.output/firefox-mv2)
npm run build-for-amo     # clean, deterministic Firefox build (see BUILD.md)
```

Load `apps/extension/.output/chrome-mv3` with **Load unpacked**. Set `TRANSCRIBE_WASM_CACHE` to reuse an existing engine cache.

The repository is an npm workspace:

```
packages/core        contracts, types, transport (RPC, base64, chunking), errors
packages/models      model catalog, download, verification, storage
packages/engine      speech engine in a Web Worker + audio decoding (and the wasm build)
packages/whatsapp    WhatsApp Web integration (DOM + page bridge)
apps/extension       the extension (WXT): manifests, background, UI
docs/                architecture and research notes
tools/               benchmark and probe scripts
```

## Model sources

Models are GGUF files published by the `handy-computer` organisation on [Hugging Face](https://huggingface.co/handy-computer), listed in the `@handy-computer/models` catalog (a copy ships with the extension). Each model has its own license, shown in the catalog.

## Limitations (please read)

- **WhatsApp Web internals are unofficial.** The extension reads the page's data structures, which WhatsApp can change at any time; it may break without notice. Using extensions with WhatsApp is not endorsed by WhatsApp and could, in principle, put an account at risk. Use it at your own risk.
- **"Todas as conversas" is on by default.** The extension reads WhatsApp Web's chat list and downloads the voice notes of all chats (inside the time window) in the background, which is a lot of media traffic through WhatsApp Web that WhatsApp may find unusual. Turn it off in the popup (Configurações) to process only the open conversation.
- Only tested on macOS with Apple Silicon and Chrome. Windows and Linux should work but are untested.
- Large models can be slow or fail to load in a browser; the recommended model is a good default.
- This project is not affiliated with WhatsApp, Meta, Handy or Hugging Face.

## Português (resumo)

**O que é:** uma extensão para Chrome que transcreve as mensagens de voz do WhatsApp Web **no seu computador**. O áudio e o texto nunca saem da sua máquina; a única conexão de rede é o download do modelo que você escolher (`huggingface.co`) e, opcionalmente, a atualização da lista de modelos (`cdn.jsdelivr.net`). Veja [PRIVACY.md](PRIVACY.md).

**Como instalar (a partir de uma release):**

1. Baixe `whatsapp-transcribe-chrome-vX.Y.Z.zip` na página de [Releases](../../releases) (e, se quiser, confira com o arquivo `.sha256`).
2. Descompacte numa pasta que você vai manter (o Chrome carrega a extensão dessa pasta; não apague nem mova depois).
3. Abra `chrome://extensions`, ligue o **Modo do desenvolvedor**, clique em **Carregar sem compactação** e escolha a pasta descompactada (a que contém o `manifest.json`).
4. Abra <https://web.whatsapp.com>, baixe um modelo pelo botão da extensão na barra do navegador e use o botão **Transcrever** em qualquer mensagem de voz.

**Firefox:** requer Firefox 128 ou mais recente. Baixe `whatsapp-transcribe-firefox-vX.Y.Z.xpi` na mesma página, abra com o Firefox (ou arraste para uma janela) e confirme em **Adicionar**; a extensão é assinada pela Mozilla e a instalação é permanente. O `.zip` de mesmo nome é a versão sem assinatura, só para `about:debugging`, e o `whatsapp-transcribe-source-vX.Y.Z.zip` é para os revisores. Detalhes em [INSTALL.md](INSTALL.md) (seção 10).

**Para compilar:** `npm ci && npm run build:chrome` (a primeira vez compila o motor WebAssembly e baixa ~2,2 GB de ferramentas). Guia completo em [INSTALL.md](INSTALL.md).

**Avisos honestos:** o WhatsApp Web não tem API oficial para isso; a extensão lê estruturas internas da página que podem mudar a qualquer momento e o uso não é endossado pelo WhatsApp, então há algum risco para a conta. A opção **Todas as conversas** vem ligada: a extensão lê a lista de conversas e baixa, em segundo plano, os áudios de todas elas dentro da janela de tempo, o que gera muito tráfego de mídia que o WhatsApp pode considerar incomum; desligue no popup se preferir só a conversa aberta. Foi testada apenas no macOS com Apple Silicon e Chrome. O Firefox ainda não foi testado no WhatsApp Web de verdade.

## License and credits

[MIT](LICENSE). Third-party notices for the bundled engine are in
`packages/engine/native/licenses/` (and shipped inside the extension under `engine/licenses/`).

Thanks to:

- [Handy](https://github.com/cjpais/Handy) by CJ Pais, whose model catalog and choice of models this project follows;
- [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (MIT), the inference engine compiled to WebAssembly here, and [ggml](https://github.com/ggml-org/ggml);
- [Emscripten](https://emscripten.org) and [WXT](https://wxt.dev) for the build tooling;
- the authors of the speech models in the catalog.

**Local Transcribe for WhatsApp Web ${VERSION}**: transcribes WhatsApp Web voice messages on your own computer, with no server and no account.

## Download (Chrome)

Get **`${ZIP}`** from the *Assets* list below, then:

1. Unzip it into a folder you will keep (Chrome loads the extension from that folder; do not move or delete it afterwards).
2. Open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the unzipped folder (the one with `manifest.json`).

sha256: `${SHA256}`

Requires Chrome 116 or newer (or another Chromium browser).

## Firefox (experimental)

Get **`${FIREFOX_ZIP}`** from the *Assets* list below (sha256: `${FIREFOX_SHA256}`). This zip is **not signed**, so it works as a temporary add-on only:

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...** and select the zip (no need to unzip it).
3. It stays until you close Firefox; repeat the steps next time.

A permanent install will come from the signed add-on once it is published. Requires Firefox 128 or newer. The reviewers' source archive is **`${SOURCE_ZIP}`** (see `BUILD.md` inside it).

## Good to know

- The speech model (about 500 MB) is downloaded on first use from Hugging Face. Apart from that download and an optional refresh of the model list, nothing leaves your computer: audio and transcripts stay local.
- This is not an official WhatsApp or Meta product. It relies on WhatsApp Web internals, which are undocumented and unofficial and can change without notice; a WhatsApp update may break it until a new release is out.

---

**Local Transcribe para WhatsApp Web ${VERSION}**: transcreve as mensagens de voz do WhatsApp Web no seu computador, sem servidor e sem conta.

## Baixar (Chrome)

Baixe **`${ZIP}`** na lista *Assets* abaixo e depois:

1. Descompacte numa pasta que você vai manter (o Chrome carrega a extensão dessa pasta; não a mova nem apague depois).
2. Abra `chrome://extensions`.
3. Ative o **Modo do desenvolvedor**.
4. Clique em **Carregar sem compactação** e escolha a pasta descompactada (a que contém o `manifest.json`).

sha256: `${SHA256}`

Requer Chrome 116 ou mais recente (ou outro navegador baseado em Chromium).

## Firefox (experimental)

Baixe **`${FIREFOX_ZIP}`** na lista *Assets* abaixo (sha256: `${FIREFOX_SHA256}`). Este zip **não é assinado**, então funciona só como extensão temporária:

1. Abra `about:debugging#/runtime/this-firefox`.
2. Clique em **Carregar extensão temporária...** e escolha o zip (não precisa descompactar).
3. Ela fica até você fechar o Firefox; repita os passos na próxima vez.

A instalação permanente virá da extensão assinada, quando ela for publicada. Requer Firefox 128 ou mais recente. O código-fonte para os revisores é **`${SOURCE_ZIP}`** (veja o `BUILD.md` dentro dele).

## Bom saber

- O modelo de fala (cerca de 500 MB) é baixado no primeiro uso, do Hugging Face. Fora esse download e uma atualização opcional da lista de modelos, nada sai do seu computador: áudio e transcrições ficam locais.
- Não é um produto oficial do WhatsApp nem da Meta. Ele depende de partes internas do WhatsApp Web, que não são documentadas nem oficiais e podem mudar sem aviso; uma atualização do WhatsApp pode quebrá-lo até sair uma nova versão.

---

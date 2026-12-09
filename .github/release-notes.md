**Local Transcribe for WhatsApp Web ${VERSION}**: transcribes WhatsApp Web voice messages on your own computer, with no server and no account.

## Download (Chrome)

Get **`${ZIP}`** from the *Assets* list below, then:

1. Unzip it into a folder you will keep (Chrome loads the extension from that folder; do not move or delete it afterwards).
2. Open `chrome://extensions`.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the unzipped folder (the one with `manifest.json`).

sha256: `${SHA256}`

Requires Chrome 116 or newer (or another Chromium browser).

## Firefox

Once Mozilla has signed it, the signed **`whatsapp-transcribe-firefox-v${VERSION}.xpi`** (with its `.sha256`) is attached to this release; look for it in the *Assets* list below. It is signed by Mozilla, so the install is permanent:

1. Download the `.xpi` and open it with Firefox (or drag it onto a Firefox window).
2. Confirm **Add**.

Requires Firefox 128 or newer. The Firefox `.zip` (**`${FIREFOX_ZIP}`**, sha256: `${FIREFOX_SHA256}`) is the unsigned build, only for temporary loading (`about:debugging`). The reviewers' source archive is **`${SOURCE_ZIP}`** (see `BUILD.md` inside it).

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

## Firefox

Depois que a Mozilla assinar, o **`whatsapp-transcribe-firefox-v${VERSION}.xpi`** assinado (com o `.sha256`) é anexado a esta release; procure-o na lista *Assets* abaixo. Ele é assinado pela Mozilla, então a instalação é permanente:

1. Baixe o `.xpi` e abra com o Firefox (ou arraste para uma janela do Firefox).
2. Confirme em **Adicionar**.

Requer Firefox 128 ou mais recente. O `.zip` do Firefox (**`${FIREFOX_ZIP}`**, sha256: `${FIREFOX_SHA256}`) é a versão sem assinatura, só para carregar de forma temporária (`about:debugging`). O código-fonte para os revisores é **`${SOURCE_ZIP}`** (veja o `BUILD.md` dentro dele).

## Bom saber

- O modelo de fala (cerca de 500 MB) é baixado no primeiro uso, do Hugging Face. Fora esse download e uma atualização opcional da lista de modelos, nada sai do seu computador: áudio e transcrições ficam locais.
- Não é um produto oficial do WhatsApp nem da Meta. Ele depende de partes internas do WhatsApp Web, que não são documentadas nem oficiais e podem mudar sem aviso; uma atualização do WhatsApp pode quebrá-lo até sair uma nova versão.

---

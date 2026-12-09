# UI reality audit

Every control the popup shows, what it promises, what the code does, and the
evidence. Verdicts after the fixes of this branch. "Real run" means the built
extension on a logged-in WhatsApp Web; no counts or contents are recorded here.

| Control (tab, label) | Promise | What the code really does | Evidence | Verdict |
| --- | --- | --- | --- | --- |
| Settings, Idioma falado | Language passed to the model | Read by the background (`settings.sourceLanguage`) and the content script for every job | `pipeline.test.ts` transcribe flow; `settings.test.ts` | works |
| Settings, Quando transcrever sozinha (Manual/Automático) | Auto queue on or off | Read by the queue runner (`isAuto`); manual drops automatic entries | `runner.test.ts` "does not enqueue anything at all in manual mode", "drops the automatic entries when the user switches to manual" | works |
| Settings, Janela de tempo | Only notes from the last N hours | Used by `isWithinWindow` in chat walks, offers and the scan; a change rescans | `runner.test.ts` window cases, `scan.test.ts` "rescans when the switch is turned on or the window changes" | works |
| Settings, Todas as conversas | Download voice notes of all chats | **Was partial**: only chats already visited stayed in the queue (no way to list chats). Now reads the chat list (`listChats`) and each chat's local database (`scanChat`) without opening anything; progress in the queue card; rescans on settings change, every 30 s for chats with new activity, fully every 10 min | `adapter-chats.test.ts`, `scan.test.ts`, `quick.test.ts` "says how many chats are being scanned"; verified on a real, logged-in WhatsApp Web: the chat list was read and the queue filled | works (needs the page modules; the DOM fallback cannot list chats and does not scan) |
| Settings, Guardar transcrições | Keep history | Gate in the background (`keepHistory`). Off: nothing stored, so the automatic queue transcribes the window again after a reload. **Relabelled** to say so | `storage.test.ts`; label text in `settings.ts` | works, label made honest |
| Settings, Formato padrão | Default export format | Default of the Transcrições format picker and of the chat dump | `pipeline.test.ts` dump, `app.test.ts` export formats | works |
| Transcrições, Baixar todos os áudios desta conversa | Transcribe the chat and download a file | **Was does-nothing in the common case**: the file was saved only by the popup, which closes on any click elsewhere. Now the WhatsApp tab saves it (`dump.file` event) even with the popup closed; notes with a transcript are not redone; the card text says the tab and chat must stay open | `pipeline.test.ts` "hands the finished dump file to the tab that ran it", `dump-runner.test.ts` | works (not run on a real chat: it would transcribe personal audio) |
| Dump progress, Cancelar | Stop the walk | `dump.cancel` aborts the walk and the running job | `pipeline.test.ts` "reports a cancelled job", `dump-runner.test.ts` | works |
| Transcrições, Baixar todas (txt, srt, vtt, json, md) | File in that format | Exporters from core, blob download | `app.test.ts` "downloads the saved transcripts in every export format", `exporters.test.ts` | works |
| Transcrições, Baixar <formato> per group | Same, for one group | Same path with a scope | `format.test.ts` selection, `app.test.ts` | works |
| Transcrições, Copiar tudo / Copiar | Copy text | Clipboard with fallback | `transcripts.test.ts`, `app.test.ts` "copies everything" | works |
| Transcrições, Agrupar por (conversa/pessoa), Ordem, Filtro | Regroup and sort | Persisted settings, used by the list and by every copy/export | `format.test.ts` grouping and ordering, `ordering.test.ts` | works |
| Transcrições, Buscar | Filter by text, contact, chat | Client-side filter over the loaded records | `format.test.ts` search helpers, `app.test.ts` search case | works |
| Transcrições, Limpar tudo / Limpar esta conversa | Delete after confirmation | `transcripts.clear` after a confirm dialog | `app.test.ts` "clears every transcript after confirming", `storage.test.ts` | works |
| Queue card, Pausar / Retomar | Pause the queue | Persisted control read by the runner; manual clicks go through a pause | `runner.test.ts` pause cases, `quick.test.ts` | works |
| Queue card, Limpar fila | Empty the queue | Drops pending and failed entries, aborts a running scan, cleared notes are not brought back. **Fixed**: it was disabled when only failures were left | `runner.test.ts` "does not bring back a note the user cleared", `scan.test.ts` "keeps cleared notes out of later scans" | works |
| Queue card, failed list | Show failures | Shows up to 3 with the reason | `quick.test.ts` "lists the notes that failed" | works |
| Queue card, Tentar de novo | (did not exist) | **Added**: retries every failed note now | `runner.test.ts` "retries every failed note right away", `quick.test.ts` | works |
| Queue card, Ativar automático | Turn auto on | Writes the setting | `quick.test.ts` | works |
| Models, Baixar / Cancelar | Download a model | Background download with progress | `models.test.ts`, `app.test.ts` progress | works |
| Models, Usar este modelo | Select it | Loads it and stores `modelId` | `app.test.ts` first run | works |
| Models, Excluir | Remove it | Confirm, remove, UI consistent | `app.test.ts` "deletes the active model" | works |
| Models, Atualizar lista / filters | Refresh the catalog | Background refresh, inline status | `app.test.ts` catalog refresh | works |
| First-run card | Recommended model, one Baixar | Shown until a model is installed | `app.test.ts` first run flow | works |
| Connection banner | Say when the extension is unreachable | Shown on disconnect | `app.test.ts` "shows the offline banner" | works |
| Theme button | Light/dark/auto | Local preference | `theme.test.ts` | works |
| Inline Transcrever button | Transcribe one note | Goes to the front of the queue | `runner.test.ts` manual cases, `adapter.test.ts` | works |

## Dead settings

None. Every field of `Settings` is read outside the settings view
(`modelId`, `sourceLanguage`, `autoTranscribe`, `autoTranscribeWindowHours`,
`autoTranscribeAllChats`, `exportFormat`, `keepHistory`, `transcriptsOrder`,
`transcriptsGroupBy`).

## Known limits

- The scan needs the page modules. In the DOM fallback the switch has no effect;
  the adapter refuses to list chats instead of pretending.
- The chat dump only works on the chat open in the tab.
- A voice note must be in the local message database; notes WhatsApp has not
  synced yet are not seen.

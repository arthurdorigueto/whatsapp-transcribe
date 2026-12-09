/*!
 * wa-probe v3 — testa, no WhatsApp Web aberto, cada estratégia de download e de
 * enumeração que o adaptador usa. Roda UMA vez e imprime poucas linhas.
 *
 * O que ele NÃO faz: não envia nada para lugar nenhum, não imprime texto, nomes,
 * números, ids, chaves de mídia nem conteúdo. Só tamanho em bytes, contagem de
 * itens e, quando falha, o nome da classe do erro e uma mensagem higienizada
 * (dígitos, ids, urls e base64 removidos). Não clica em botões, não reproduz e
 * não marca nada como ouvido.
 *
 * Uso: abra uma conversa com mensagens de voz, abra o console (F12 → Console),
 * cole este arquivo inteiro e pressione Enter. Instruções em README.md.
 */
(() => {
  'use strict';

  const VERSION = '3.0.0';
  const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]{0,39}$/;
  const VIEW_ONCE_ICON = /view.?once|one.?time|uma.?vez/i;
  const AUDIO_TYPE = /^(audio\/|video\/ogg|application\/ogg)/i;
  const PAGE = 200;

  if (window.__waProbeRunning) {
    console.log('[wa-probe] já está rodando; aguarde o relatório anterior.');
    return;
  }
  window.__waProbeRunning = true;

  const safe = (fn, fallback = null) => {
    try {
      const value = fn();
      return value === undefined ? fallback : value;
    } catch {
      return fallback;
    }
  };
  const withTimeout = (promise, ms) =>
    Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
    ]);

  // Nada identificável passa por aqui.
  const sanitize = (value) => {
    const text = typeof value === 'string' ? value : String(safe(() => value.message, '') || value);
    return text
      .replace(/https?:\/\/\S+/gi, '<url>')
      .replace(/[\w.+-]+@[\w.-]+/g, '<id>')
      .replace(/[A-Za-z0-9+/]{40,}={0,2}/g, '<b64>')
      .replace(/\d+/g, 'N')
      .slice(0, 80);
  };
  const describeError = (error) => {
    const name = safe(() => error.name, 'Error');
    return `${IDENT.test(name || '') ? name : 'Error'}: ${sanitize(error)}`;
  };

  const lines = [];
  const report = (label, text) => {
    lines.push(`${label}: ${text}`);
    console.log(`[wa-probe] ${label}: ${text}`);
  };

  // ---------------------------------------------------------------- loader ---
  const loader = {
    importNamespace: safe(() => typeof window.importNamespace === 'function', false),
    require: safe(() => typeof window.require === 'function', false),
    errorGuard: safe(() => typeof window.ErrorGuard === 'object', false),
  };
  const cache = new Map();
  const req = (name) => {
    if (cache.has(name)) return cache.get(name);
    let mod = null;
    if (loader.errorGuard) safe(() => window.ErrorGuard.skipGuardGlobal(true));
    if (loader.importNamespace) mod = safe(() => window.importNamespace(name));
    if (!mod && loader.require) mod = safe(() => window.require(name));
    cache.set(name, mod || null);
    return mod || null;
  };
  const unwrap = (mod) => {
    let value = mod;
    for (let hop = 0; hop < 2; hop += 1) {
      if (!value || typeof value !== 'object') break;
      const keys = safe(() => Object.keys(value), []) || [];
      const inner = safe(() => value.default);
      if (!inner || (typeof inner !== 'object' && typeof inner !== 'function')) break;
      if (keys.length > 3) break;
      value = inner;
    }
    return value;
  };
  const field = (mod, name) => {
    if (!mod) return undefined;
    for (const candidate of [mod, safe(() => mod.default), safe(() => mod.default?.default)]) {
      if (!candidate) continue;
      const value = safe(() => candidate[name]);
      if (value !== undefined && value !== null) return value;
    }
    return undefined;
  };
  const isCollection = (value) =>
    !!value &&
    typeof value === 'object' &&
    (typeof safe(() => value.getModelsArray) === 'function' ||
      typeof safe(() => value.get) === 'function');

  function findCollection(moduleNames, fields) {
    for (const moduleName of moduleNames) {
      const mod = req(moduleName);
      if (!mod) continue;
      for (const name of fields) {
        const value = field(mod, name);
        if (isCollection(value)) return value;
      }
      const inner = unwrap(mod);
      if (isCollection(inner)) return inner;
    }
    return null;
  }

  const wid = (value) => {
    if (typeof value === 'string') return value.includes('@') ? value : null;
    const serialized = safe(() => value._serialized);
    if (typeof serialized === 'string' && serialized.includes('@')) return serialized;
    const user = safe(() => value.user);
    const server = safe(() => value.server);
    if (typeof user === 'string' && typeof server === 'string') return `${user}@${server}`;
    const text = safe(() => value.toString?.());
    return typeof text === 'string' && text.includes('@') ? text : null;
  };

  const bareOf = (id) => {
    if (typeof id === 'string') {
      if (!id.includes('_')) return id;
      const parts = id.split('_');
      return parts.length >= 3 ? parts[2] : null;
    }
    const bare = safe(() => id.id);
    return typeof bare === 'string' ? bare : null;
  };
  const remoteOf = (id) => {
    if (typeof id === 'string') {
      const parts = id.split('_');
      return parts.length >= 3 ? parts[1] : null;
    }
    const remote = safe(() => wid(id.remote));
    return typeof remote === 'string' ? remote : null;
  };
  const fromMeOf = (id) =>
    typeof id === 'string' ? id.startsWith('true_') : safe(() => id.fromMe === true, false);
  const serializedOf = (id) => {
    const bare = bareOf(id);
    const remote = remoteOf(id);
    if (!bare || !remote) return null;
    return `${fromMeOf(id) ? 'true' : 'false'}_${remote}_${bare}`;
  };

  const isViewOnce = (model) =>
    safe(() => model.isViewOnce === true || model.mediaData?.isViewOnce === true, false);
  const isAudio = (model) =>
    safe(
      () =>
        !isViewOnce(model) &&
        (model.type === 'ptt' ||
          model.type === 'audio' ||
          (model.type === 'document' && AUDIO_TYPE.test(model.mimetype || ''))),
      false,
    );
  const sizeOf = (value) => {
    if (!value) return 0;
    if (typeof value.size === 'number') return value.size;
    if (typeof value.byteLength === 'number') return value.byteLength;
    if (typeof value.length === 'number') return value.length;
    const nested = safe(() => value.decrypted || value.blob || value.data);
    if (nested && nested !== value) return sizeOf(nested);
    return 0;
  };

  // ------------------------------------------------------------------ main ---
  (async () => {
    const started = Date.now();
    report('versão', `${VERSION} (só estrutura; nada sai do navegador)`);

    let mods = {};
    const deadline = Date.now() + 10_000;
    const wanted = [
      'WAWebCollections',
      'WAWebChatCollection',
      'WAWebChatStore',
      'WAWebMsgCollection',
      'WAWebMsgStore',
      'WAWebDBMessageFindLocal',
      'WAWebChatLoadMessages',
      'WAWebDownloadManager',
      'WAWebMediaInMemoryBlobCache',
      'WAWebMediaBlobCache',
      'WAWebLruMediaStore',
      'WAWebMsgKey',
    ];
    while (Date.now() < deadline) {
      mods = Object.fromEntries(wanted.map((name) => [name, req(name)]));
      if (
        (mods.WAWebChatCollection || mods.WAWebCollections) &&
        (mods.WAWebMsgCollection || mods.WAWebCollections)
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    const Chat = findCollection(
      ['WAWebCollections', 'WAWebChatCollection', 'WAWebChatStore'],
      ['ChatCollection', 'Chat', 'chatCollection', 'default'],
    );
    const Msg = findCollection(
      ['WAWebCollections', 'WAWebMsgCollection', 'WAWebMsgStore'],
      ['MsgCollection', 'Msg', 'msgCollection', 'default'],
    );
    const findLocal = mods.WAWebDBMessageFindLocal || null;
    const chatLoad = mods.WAWebChatLoadMessages || null;

    report('coleções', Chat && Msg ? 'ok' : `Chat=${!!Chat} Msg=${!!Msg}`);
    if (!Chat || !Msg) {
      report('resultado', 'sem coleções; nada mais a testar (build mudou os nomes)');
      window.__waProbeRunning = false;
      return;
    }

    // Conversa ativa: a mesma ordem do adaptador.
    let chat = safe(() => Chat.getActive?.());
    if (!chat) {
      const tally = new Map();
      for (const model of safe(() => Msg.getModelsArray?.() ?? [], []) || []) {
        const remote = remoteOf(safe(() => model.id) || {});
        if (!remote) continue;
        const entry = tally.get(remote) || { remote, n: 0 };
        entry.n += 1;
        tally.set(remote, entry);
      }
      let best = null;
      for (const entry of tally.values()) if (!best || entry.n > best.n) best = entry;
      if (best) chat = safe(() => Chat.get?.(best.remote)) || null;
    }
    const chatId = chat ? wid(safe(() => chat.id)) : null;
    report('conversa', chatId ? 'ok' : 'não resolvida');
    if (!chat || !chatId) {
      window.__waProbeRunning = false;
      return;
    }

    const sameChat = (model) => remoteOf(safe(() => model.id) || {}) === chatId;
    let loaded = safe(() => chat.msgs?.getModelsArray?.(), null);
    if (!Array.isArray(loaded)) loaded = safe(() => Msg.getModelsArray?.() ?? [], []) || [];
    loaded = loaded.filter(sameChat);

    // ---------------------------------------------------------- enumeração ---
    report('enum chat.msgs', `${loaded.length} itens (${loaded.filter(isAudio).length} áudios)`);

    let all = safe(() => Msg.getModelsArray?.() ?? [], []) || [];
    report(
      'enum Msg.getModelsArray',
      `${all.length} itens (${all.filter(sameChat).filter(isAudio).length} áudios desta conversa)`,
    );

    let dbAll = [];
    const find = safe(() => findLocal?.msgFindByDirection);
    if (typeof find === 'function') {
      try {
        const keyMod = mods.WAWebMsgKey || mods.WAWebMsgKeyImpl;
        const fromString = field(keyMod, 'fromString');
        let anchor = safe(() => chat.lastReceivedKey) || null;
        const firstSerialized = serializedOf(anchor);
        if (firstSerialized && typeof fromString === 'function') {
          anchor = safe(() => fromString(firstSerialized), anchor) || anchor;
        }
        const seen = new Set();
        let pages = 0;
        for (let guard = 0; guard < 30 && anchor; guard += 1) {
          const result = await withTimeout(
            find({ anchor, count: PAGE, direction: 'before' }),
            15_000,
          );
          const page = Array.isArray(result) ? result : safe(() => result.messages, []) || [];
          if (page.length === 0) break;
          pages += 1;
          for (const record of page) {
            const key = serializedOf(safe(() => record.id)) || bareOf(safe(() => record.id));
            if (key) seen.add(key);
            dbAll.push(record);
          }
          const next = safe(() => page[0].id) || null;
          const nextKey = serializedOf(next) || bareOf(next);
          const anchorKey = serializedOf(anchor) || bareOf(anchor);
          if (!nextKey || nextKey === anchorKey) break;
          anchor = next;
        }
        const audioCount = dbAll.filter(isAudio).length;
        report('enum msgFindByDirection', `${dbAll.length} itens em ${pages} página(s) (${audioCount} áudios)`);
      } catch (error) {
        report('enum msgFindByDirection', `ERR ${describeError(error)}`);
      }
    } else {
      report('enum msgFindByDirection', 'indisponível');
    }

    const findMedia = safe(() => findLocal?.msgFindMedia);
    if (typeof findMedia === 'function') {
      try {
        const result = await withTimeout(
          findMedia({ chat: chatId, count: PAGE, mediaType: 'allMedia', direction: 'before' }),
          15_000,
        );
        const list = Array.isArray(result) ? result : safe(() => result.messages, []) || [];
        report('enum msgFindMedia', `${list.length} itens (${list.filter(isAudio).length} áudios)`);
      } catch (error) {
        report('enum msgFindMedia', `ERR ${describeError(error)}`);
      }
    } else {
      report('enum msgFindMedia', 'indisponível');
    }

    // ------------------------------------------------------------ download ---
    // Um áudio não view-once: primeiro carregado; se não houver, um vindo do banco.
    let target = loaded.find(isAudio) || dbAll.find(isAudio) || null;
    if (target && !safe(() => typeof target.downloadMedia === 'function', false)) {
      const serialized = serializedOf(safe(() => target.id));
      const found = serialized ? safe(() => Msg.get?.(serialized)) : null;
      if (found) target = found;
      else if (typeof safe(() => Msg.modelClass) === 'function' && serialized) {
        target = safe(() => new Msg.modelClass({ ...target, recvFresh: false })) || target;
      }
    }
    if (!target) {
      report('download', 'sem áudio não view-once para testar');
      report('tempo', `${Date.now() - started} ms`);
      window.__waProbeRunning = false;
      return;
    }

    const mediaData = safe(() => target.mediaData, {}) || {};
    const filehash = safe(() => mediaData.filehash || target.mediaObject?.filehash, null);
    const blobCache =
      field(mods.WAWebMediaInMemoryBlobCache, 'InMemoryMediaBlobCache') ||
      field(mods.WAWebMediaInMemoryBlobCache, 'MediaBlobCache') ||
      field(mods.WAWebMediaBlobCache, 'InMemoryMediaBlobCache') ||
      field(mods.WAWebMediaBlobCache, 'MediaBlobCache') ||
      null;
    const lru = field(mods.WAWebLruMediaStore, 'LruMediaStore') || null;
    const downloader =
      field(mods.WAWebDownloadManager, 'DownloadManager') || mods.WAWebDownloadManager || null;

    const attached = async () => {
      const candidates = [
        safe(() => target.mediaObject?.mediaBlob),
        safe(() => target.mediaData?.mediaBlob),
        safe(() => target._data?.mediaBlob),
      ];
      for (const value of candidates) {
        if (!value) continue;
        const forced = safe(() => (typeof value.forceToBlob === 'function' ? value.forceToBlob() : value));
        if (forced) {
          const resolved = await forced;
          if (sizeOf(resolved) > 0) return resolved;
        }
      }
      return null;
    };

    const download = async () => {
      if (typeof safe(() => target.downloadMedia) === 'function') {
        await target.downloadMedia({
          downloadEvenIfExpensive: true,
          rmrReason: 1,
          isUserInitiated: true,
        });
      }
      const direct = await attached();
      if (direct) return direct;
      if (blobCache && filehash) {
        const cached = safe(() => blobCache.get(filehash));
        if (cached) return cached;
      }
      if (lru && filehash) {
        const cached = safe(() => lru.get(filehash));
        if (cached) return cached;
      }
      return null;
    };

    const managerParams = () => {
      const out = { type: 'ptt', mimetype: mediaData.mimetype || target.mimetype || 'audio/ogg', downloadQta: false };
      for (const key of [
        'filehash',
        'encFilehash',
        'directPath',
        'mediaKey',
        'mediaKeyTimestamp',
        'fileEncSha256',
        'fileSha256',
      ]) {
        const value = safe(() => mediaData[key]);
        if (value !== undefined && value !== null && value !== '') out[key] = value;
      }
      return out;
    };

    const strategies = [
      ['lru', async () => (lru && filehash ? await lru.get(filehash) : null)],
      ['mem', async () => (blobCache && filehash ? await blobCache.get(filehash) : null)],
      ['mediaObject', attached],
      ['downloadMedia', download],
      [
        'manager',
        async () => {
          if (!downloader) return null;
          const fn = safe(() => downloader.downloadAndMaybeDecrypt || downloader.downloadAndDecrypt);
          if (typeof fn !== 'function') return null;
          return fn.call(downloader, managerParams());
        },
      ],
    ];

    for (const [name, run] of strategies) {
      if (name === 'lru' && !lru) {
        report(`download ${name}`, 'indisponível');
        continue;
      }
      if (name === 'mem' && !blobCache) {
        report(`download ${name}`, 'indisponível');
        continue;
      }
      if (name === 'manager' && !downloader) {
        report(`download ${name}`, 'indisponível');
        continue;
      }
      try {
        const value = await withTimeout(Promise.resolve().then(run), 15_000);
        const size = sizeOf(value);
        report(`download ${name}`, size > 0 ? `ok ${size} bytes` : 'ERR vazio');
      } catch (error) {
        report(`download ${name}`, `ERR ${describeError(error)}`);
      }
    }

    report('tempo', `${Date.now() - started} ms`);
    window.__waProbeReport = { version: VERSION, lines };
    window.__waProbeRunning = false;
  })().catch((error) => {
    window.__waProbeRunning = false;
    console.log('[wa-probe] falhou antes de terminar:', describeError(error));
  });
})();
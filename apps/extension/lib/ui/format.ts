/**
 * Pure formatting, filtering and ranking helpers for the UI.
 *
 * Nothing here touches the DOM, so it can be unit tested in Node. UI strings
 * are Brazilian Portuguese; identifiers and comments are English.
 */

import type {
  DumpState,
  DumpStatus,
  ExportFormat,
  SerializedError,
  TranscriptOrder,
  TranscriptRecord,
} from '@whatsapp-transcribe/core';
import type { ModelDescriptor } from '@whatsapp-transcribe/core';

/** Above this a model is likely to exhaust a wasm32 heap in a browser tab. */
export const BROWSER_RISKY_BYTES = 1.5 * 1024 ** 3;

/**
 * wasm32 can address at most 4 GiB, and browsers keep far less than that
 * available; a model above this cannot be loaded by the current engine.
 */
export const BROWSER_UNSUPPORTED_BYTES = 3.5 * 1024 ** 3;

/** Models at or below this size that speak Portuguese are marked "recomendado". */
export const RECOMMENDED_MAX_BYTES = 1 * 1024 ** 3;
/** The voice model the catalog recommends for Portuguese, as of the Handy catalog. */
export const RECOMMENDED_MODEL_ID = 'cohere-transcribe-2.0-nano';

export type ModelRisk = 'ok' | 'risky' | 'unsupported';

export function modelRisk(sizeBytes: number): ModelRisk {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return 'ok';
  if (sizeBytes >= BROWSER_UNSUPPORTED_BYTES) return 'unsupported';
  if (sizeBytes >= BROWSER_RISKY_BYTES) return 'risky';
  return 'ok';
}

/** `1,2 GB`, `850 MB`, `0 B`. */
export function formatBytes(bytes: number | null | undefined, locale = 'pt-BR'): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const unitLabel = units[unit] ?? 'B';
  return `${value.toLocaleString(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })} ${unitLabel}`;
}

const DATE_TIME = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const DATE_ONLY = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short' });

/** ISO-8601 to `09/12/2026 14:03`, or a friendly fallback when absent/invalid. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Data desconhecida';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Data desconhecida';
  return DATE_TIME.format(date);
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return 'Data desconhecida';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Data desconhecida';
  return DATE_ONLY.format(date);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes} min ${seconds} s`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

/** `72%`, or `null` when the value is unknown (render an indeterminate bar). */
export function formatPercent(fraction: number | null | undefined): string | null {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return null;
  const clamped = Math.min(1, Math.max(0, fraction));
  return `${Math.round(clamped * 100)}%`;
}

export function clampFraction(fraction: number | null | undefined): number | null {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return null;
  return Math.min(1, Math.max(0, fraction));
}

/** Lowercase, accent-insensitive form used by the search boxes. */
export function normalizeSearch(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** True when every whitespace-separated token of `query` appears in `haystack`. */
export function matchesQuery(haystack: readonly (string | null | undefined)[], query: string): boolean {
  const tokens = normalizeSearch(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const text = normalizeSearch(haystack.filter(Boolean).join(' '));
  return tokens.every((token) => text.includes(token));
}

const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  auto: 'Detectar automaticamente',
  af: 'Africâner',
  am: 'Amárico',
  ar: 'Árabe',
  as: 'Assamês',
  az: 'Azerbaijano',
  ba: 'Bashkir',
  be: 'Bielorrusso',
  bg: 'Búlgaro',
  bn: 'Bengali',
  bo: 'Tibetano',
  bs: 'Bósnio',
  ca: 'Catalão',
  cs: 'Tcheco',
  cy: 'Galês',
  da: 'Dinamarquês',
  de: 'Alemão',
  el: 'Grego',
  en: 'Inglês',
  es: 'Espanhol',
  et: 'Estoniano',
  eu: 'Basco',
  fa: 'Persa',
  fi: 'Finlandês',
  fil: 'Filipino',
  fo: 'Feroês',
  fr: 'Francês',
  ga: 'Irlandês',
  gl: 'Galego',
  gu: 'Gujarati',
  ha: 'Hauçá',
  he: 'Hebraico',
  hi: 'Hindi',
  hr: 'Croata',
  hu: 'Húngaro',
  hy: 'Armênio',
  id: 'Indonésio',
  is: 'Islandês',
  it: 'Italiano',
  ja: 'Japonês',
  jv: 'Javanês',
  ka: 'Georgiano',
  kk: 'Cazaque',
  km: 'Khmer',
  kn: 'Canarês',
  ko: 'Coreano',
  la: 'Latim',
  lb: 'Luxemburguês',
  lo: 'Laosiano',
  lt: 'Lituano',
  lv: 'Letônio',
  mg: 'Malgaxe',
  mi: 'Maori',
  mk: 'Macedônio',
  ml: 'Malaiala',
  mn: 'Mongol',
  mr: 'Marata',
  ms: 'Malaio',
  mt: 'Maltês',
  my: 'Birmanês',
  ne: 'Nepalês',
  nl: 'Holandês',
  nn: 'Norueguês (Nynorsk)',
  no: 'Norueguês',
  oc: 'Occitano',
  pa: 'Punjabi',
  pl: 'Polonês',
  ps: 'Pashto',
  pt: 'Português',
  ro: 'Romeno',
  ru: 'Russo',
  sa: 'Sânscrito',
  sd: 'Sindi',
  si: 'Cingalês',
  sk: 'Eslovaco',
  sl: 'Esloveno',
  sn: 'Shona',
  so: 'Somali',
  sq: 'Albanês',
  sr: 'Sérvio',
  su: 'Sundanês',
  sv: 'Sueco',
  sw: 'Suaíli',
  ta: 'Tâmil',
  te: 'Telugu',
  th: 'Tailandês',
  tk: 'Turcomeno',
  tl: 'Tagalo',
  tr: 'Turco',
  tt: 'Tártaro',
  ug: 'Uigur',
  uk: 'Ucraniano',
  ur: 'Urdu',
  uz: 'Uzbeque',
  vi: 'Vietnamita',
  yi: 'Iídiche',
  yue: 'Cantonês',
  zh: 'Chinês',
  zu: 'Zulu',
};

/** Display name of a language code, falling back to `Intl.DisplayNames`. */
export function languageLabel(code: string, locale = 'pt-BR'): string {
  const base = code.toLowerCase().split('-')[0] ?? code;
  const known = LANGUAGE_NAMES[code.toLowerCase()] ?? LANGUAGE_NAMES[base];
  if (known !== undefined) return known;

  try {
    const display = new Intl.DisplayNames([locale], { type: 'language' });
    const label = display.of(code);
    if (label && label !== code) {
      return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1);
    }
  } catch {
    // Older engines may lack `Intl.DisplayNames`; show the raw code.
  }
  return code.toUpperCase();
}

/** Language filter "all" sentinel (not a valid language code). */
export const LANGUAGE_FILTER_ALL = 'all';

/** Languages present in the catalog, Portuguese first, then alphabetical. */
export function availableLanguages(models: readonly ModelDescriptor[]): string[] {
  const codes = new Set<string>();
  for (const model of models) {
    for (const code of model.languages) codes.add(code.toLowerCase());
  }
  return [...codes].sort((a, b) => {
    if (a === 'pt') return -1;
    if (b === 'pt') return 1;
    return languageLabel(a).localeCompare(languageLabel(b), 'pt-BR');
  });
}

export function supportsLanguage(model: ModelDescriptor, language: string): boolean {
  if (language === LANGUAGE_FILTER_ALL) return true;
  const code = language.toLowerCase();
  const base = code.split('-')[0] ?? code;
  return model.languages.some((value) => {
    const candidate = value.toLowerCase();
    return candidate === code || candidate === base;
  });
}

/** Portuguese-capable and small enough to run comfortably in a wasm heap. */
export function isRecommended(model: ModelDescriptor): boolean {
  return (
    model.sizeBytes > 0 &&
    model.sizeBytes <= RECOMMENDED_MAX_BYTES &&
    supportsLanguage(model, 'pt')
  );
}

export interface ModelRanking {
  readonly installedIds: readonly string[];
  readonly activeId: string | null;
  /** Lower sorts first: 0 active, 1 recommended, 2 installed, 3 other. */
  readonly rank?: number;
}

function modelRank(model: ModelDescriptor, ranking: ModelRanking): number {
  if (ranking.activeId === model.id) return 0;
  if (isRecommended(model)) return 1;
  if (ranking.installedIds.includes(model.id)) return 2;
  return 3;
}

/**
 * Applicable models, best first. Within a rank the catalog order wins: the
 * provider (Handy) already lists its models best first, so Cohere Transcribe 2
 * Nano comes before Parakeet and Whisper Base regardless of their sizes.
 */
export function rankModels(
  models: readonly ModelDescriptor[],
  ranking: ModelRanking,
): ModelDescriptor[] {
  return [...models].sort((a, b) => modelRank(a, ranking) - modelRank(b, ranking));
}

export interface ModelFilters {
  readonly query: string;
  readonly language: string;
  readonly installedIds: readonly string[];
  readonly activeId: string | null;
}

/** Search + language filter + recommendation ordering, in one place. */
export function visibleModels(
  models: readonly ModelDescriptor[],
  filters: ModelFilters,
): ModelDescriptor[] {
  const matched = models.filter(
    (model) =>
      supportsLanguage(model, filters.language) &&
      matchesQuery([model.name, model.family, model.id, model.languages.join(' ')], filters.query),
  );
  return rankModels(matched, { installedIds: filters.installedIds, activeId: filters.activeId });
}

/**
 * `Português, Inglês, Espanhol +11` or `99 idiomas`. Portuguese always comes
 * first when the model speaks it, because that is what this extension is for.
 */
export function modelLanguageSummary(model: ModelDescriptor, limit = 4): string {
  const languages = [...model.languages].sort(
    (a, b) => Number(b.toLowerCase() === 'pt') - Number(a.toLowerCase() === 'pt'),
  );
  if (languages.length > 20) {
    return supportsLanguage(model, 'pt')
      ? `Português e mais ${languages.length - 1} idiomas`
      : `${languages.length} idiomas`;
  }
  const shown = languages.slice(0, limit).map((code) => languageLabel(code));
  const rest = languages.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} +${rest}` : shown.join(', ');
}

const LICENSE_NAMES: Readonly<Record<string, string>> = {
  'apache-2.0': 'Apache 2.0',
  mit: 'MIT',
  'cc-by-4.0': 'CC BY 4.0',
  'cc-by-sa-4.0': 'CC BY-SA 4.0',
  'cc-by-nc-4.0': 'CC BY-NC 4.0',
  'cc-by-nc-sa-4.0': 'CC BY-NC-SA 4.0',
  'bsd-3-clause': 'BSD 3-Clause',
  'bsd-2-clause': 'BSD 2-Clause',
  'gpl-3.0': 'GPL 3.0',
  'lgpl-3.0': 'LGPL 3.0',
};

export function licenseLabel(license: string | null | undefined): string {
  if (!license) return 'Licença não informada';
  const key = license.toLowerCase();
  return LICENSE_NAMES[key] ?? license;
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  internal: 'Erro interno da extensão.',
  timeout: 'A operação demorou demais e foi interrompida.',
  unhandled_method: 'Recurso indisponível nesta versão da extensão.',
  not_implemented: 'Ainda não implementado.',
  invalid_request: 'Pedido inválido.',
  cancelled: 'Operação cancelada.',
  unsupported_audio: 'Formato de áudio não suportado.',
  audio_decode_failed: 'Não foi possível decodificar o áudio.',
  engine_not_ready: 'O motor de transcrição ainda não está pronto.',
  model_not_installed: 'O modelo escolhido não está instalado.',
  model_load_failed: 'Não foi possível carregar o modelo na memória.',
  model_download_failed: 'Não foi possível baixar o modelo.',
  checksum_mismatch: 'O arquivo baixado está corrompido (checksum não confere).',
  storage_error: 'Não foi possível gravar no armazenamento do navegador.',
  network_error: 'Falha de rede. Verifique a conexão e tente de novo.',
  transcription_failed: 'A transcrição falhou.',
  unsupported: 'Este navegador não oferece o que o motor precisa.',
};

/** pt-BR sentence for an error crossing the RPC boundary, never its raw text. */
export function errorMessage(error: SerializedError | null | undefined): string {
  if (!error) return 'Erro desconhecido.';
  return ERROR_MESSAGES[error.code] ?? error.message ?? 'Erro desconhecido.';
}

export const EXPORT_FORMAT_LABELS: Readonly<Record<ExportFormat, string>> = {
  txt: 'Texto (.txt)',
  md: 'Markdown (.md)',
  json: 'JSON (.json)',
  srt: 'Legendas SRT (.srt)',
  vtt: 'Legendas WebVTT (.vtt)',
};

export function exportFormatLabel(format: ExportFormat): string {
  return EXPORT_FORMAT_LABELS[format] ?? format;
}

export const DUMP_STATE_LABELS: Readonly<Record<DumpState, string>> = {
  running: 'Em andamento',
  completed: 'Concluído',
  cancelled: 'Cancelado',
  failed: 'Falhou',
};

export function dumpStateLabel(state: DumpState): string {
  return DUMP_STATE_LABELS[state] ?? state;
}

/** Fraction done for a dump, or `null` while the chat enumeration is running. */
export function dumpProgress(status: DumpStatus): number | null {
  if (status.voiceMessagesFound <= 0) return null;
  return Math.min(1, Math.max(0, status.processed / status.voiceMessagesFound));
}

export type TranscriptGroupKind = 'chat' | 'sender';

/** Which slice of the saved transcripts an action (copy/download) applies to. */
export interface TranscriptScope {
  readonly chatId?: string;
  readonly senderKey?: string;
}

export interface TranscriptGroup {
  readonly key: string;
  readonly kind: TranscriptGroupKind;
  /** Set for `chat` groups, `null` for `sender` groups. */
  readonly chatId: string | null;
  /** Set for `sender` groups, `null` for `chat` groups. */
  readonly senderKey: string | null;
  readonly title: string;
  /** Extra context shown under the title, e.g. how many conversations. */
  readonly subtitle: string | null;
  readonly records: readonly TranscriptRecord[];
  /** Most recent `sentAt`/`createdAt` in the group, ISO-8601. */
  readonly lastAt: string;
}

/** Stable, case/accent-insensitive identity of a sender. */
export function senderKey(record: TranscriptRecord): string {
  if (record.outgoing) return 'you';
  return normalizeSearch(record.senderName ?? '') || 'unknown';
}

function senderTitle(record: TranscriptRecord): string {
  if (record.outgoing) return 'Você';
  return record.senderName?.trim() || 'Participante';
}

/** Newest first (`newest`) or oldest first (`oldest`), by when the note was sent. */
export function sortTranscripts(
  records: readonly TranscriptRecord[],
  order: TranscriptOrder,
): TranscriptRecord[] {
  const direction = order === 'oldest' ? 1 : -1;
  return [...records].sort((a, b) => {
    const byTime = (timestampOf(a) - timestampOf(b)) * direction;
    if (byTime !== 0) return byTime;
    return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * direction;
  });
}

/** Keeps only the records a copy/download scope refers to. */
export function selectTranscripts(
  records: readonly TranscriptRecord[],
  scope?: TranscriptScope,
): TranscriptRecord[] {
  if (scope === undefined) return [...records];
  return records.filter((record) => {
    if (scope.chatId !== undefined && record.chatId !== scope.chatId) return false;
    if (scope.senderKey !== undefined && senderKey(record) !== scope.senderKey) return false;
    return true;
  });
}

export interface GroupTranscriptsOptions {
  readonly by?: TranscriptGroupKind;
  readonly order?: TranscriptOrder;
}

/**
 * Groups saved transcripts by conversation (default) or by person, with the
 * groups and the records inside each group following `order` (newest first by
 * default, matching what the page shows and what exports must follow).
 */
export function groupTranscripts(
  records: readonly TranscriptRecord[],
  options: GroupTranscriptsOptions = {},
): TranscriptGroup[] {
  const by = options.by ?? 'chat';
  const order = options.order ?? 'newest';
  const buckets = new Map<string, { title: string; records: TranscriptRecord[] }>();

  for (const record of records) {
    const key = by === 'chat' ? record.chatId : senderKey(record);
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, {
        title: by === 'chat' ? record.chatTitle?.trim() || 'Conversa sem título' : senderTitle(record),
        records: [record],
      });
    } else {
      bucket.records.push(record);
    }
  }

  const direction = order === 'oldest' ? 1 : -1;
  return [...buckets.entries()]
    .map(([key, bucket]) => {
      const sorted = [...bucket.records].sort((a, b) => (timestampOf(a) - timestampOf(b)) * direction);
      const last = sorted.reduce<TranscriptRecord | null>(
        (latest, record) => (latest === null || timestampOf(record) > timestampOf(latest) ? record : latest),
        null,
      );
      const chats = new Set(sorted.map((record) => record.chatId));
      return {
        key,
        kind: by,
        chatId: by === 'chat' ? key : null,
        senderKey: by === 'sender' ? key : null,
        title: bucket.title,
        subtitle: by === 'sender' && chats.size > 1 ? `${chats.size} conversas` : null,
        records: sorted,
        lastAt: last ? new Date(timestampOf(last)).toISOString() : new Date(0).toISOString(),
      };
    })
    .sort((a, b) => (timestampOfIso(a.lastAt) - timestampOfIso(b.lastAt)) * direction);
}

function timestampOf(record: TranscriptRecord): number {
  const value = record.sentAt ?? record.createdAt;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function timestampOfIso(iso: string): number {
  const time = new Date(iso).getTime();
  return Number.isNaN(time) ? 0 : time;
}

/** Scope that copies/downloads exactly one rendered group. */
export function groupScope(group: TranscriptGroup): TranscriptScope {
  if (group.kind === 'chat') return { chatId: group.chatId ?? group.key };
  return { senderKey: group.senderKey ?? group.key };
}

/**
 * Groups visible under the search box. A group survives when its title matches
 * or any of its records matches; only matching records are kept in that case.
 */
export function searchTranscriptGroups(
  groups: readonly TranscriptGroup[],
  query: string,
): TranscriptGroup[] {
  if (normalizeSearch(query) === '') return [...groups];
  const result: TranscriptGroup[] = [];
  for (const group of groups) {
    const titleMatches = matchesQuery([group.title], query);
    const records = titleMatches
      ? group.records
      : group.records.filter((record) =>
          matchesQuery([record.text, record.senderName, record.chatTitle], query),
        );
    if (titleMatches || records.length > 0) {
      result.push({ ...group, records });
    }
  }
  return result;
}

/**
 * The model the popup offers in one click: the catalog's recommended id when it
 * is there, else the first model that fits a browser tab and speaks Portuguese,
 * else the first model at all.
 */
export function pickRecommended(models: readonly ModelDescriptor[]): ModelDescriptor | null {
  const preferred = models.find((model) => model.id === RECOMMENDED_MODEL_ID);
  if (preferred !== undefined) return preferred;
  const fits = models.filter((model) => modelRisk(model.sizeBytes) === 'ok' && supportsLanguage(model, 'pt'));
  if (fits.length > 0) return fits[0] ?? null;
  const usable = models.filter((model) => modelRisk(model.sizeBytes) !== 'unsupported');
  return usable[0] ?? models[0] ?? null;
}

/** Fallback label for a voice note whose sender WhatsApp did not expose. */
export function senderLabel(record: TranscriptRecord): string {
  if (record.outgoing) return 'Você';
  return record.senderName?.trim() || 'Participante';
}

export function truncate(text: string, max = 160): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Human summary of the engine for the status strip. */
export function engineSummary(status: {
  readonly state: string;
  readonly backend: string | null;
  readonly threads: number;
  readonly modelId: string | null;
}): string {
  switch (status.state) {
    case 'ready':
      return 'Motor pronto';
    case 'loading-model':
      return 'Carregando modelo…';
    case 'initializing':
      return 'Iniciando motor…';
    case 'unsupported':
      return 'Navegador sem suporte ao motor';
    case 'error':
      return 'Motor com erro';
    default:
      return 'Motor ocioso';
  }
}

/** Languages offered in the settings page: installed models first, then common. */
export function settingsLanguages(
  installedModels: readonly ModelDescriptor[],
  allModels: readonly ModelDescriptor[],
): string[] {
  const pool = installedModels.length > 0 ? installedModels : allModels;
  const codes = new Set<string>(['pt', 'en', 'es']);
  for (const model of pool) {
    for (const code of model.languages) {
      const base = code.toLowerCase().split('-')[0];
      if (base && codes.size < 40) codes.add(base);
    }
  }
  return [...codes].sort((a, b) => {
    if (a === 'pt') return -1;
    if (b === 'pt') return 1;
    return languageLabel(a).localeCompare(languageLabel(b), 'pt-BR');
  });
}

/**
 * The one product name and description. The manifest (Chrome and Firefox), the
 * toolbar tooltip, the popup header and the page titles all use these, and they
 * match the README and the release notes. Keep the name under the store limit
 * (75 characters) and the description under 132. Chrome suggests about 12
 * characters for `short_name`; it is only a hint, an unpacked build loads fine.
 */
export const PRODUCT_NAME = 'Local Transcribe for WhatsApp Web';

/**
 * Where the full name does not fit on one line (the popup header, the
 * manifest `short_name`). The full name stays available as a tooltip.
 */
export const PRODUCT_SHORT_NAME = 'Local Transcribe';

export const PRODUCT_DESCRIPTION =
  'Transcribes WhatsApp Web voice messages on your own computer. The speech model runs locally; audio and text never leave it.';

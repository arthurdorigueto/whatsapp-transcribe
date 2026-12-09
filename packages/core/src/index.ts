/**
 * `@whatsapp-transcribe/core` — contracts shared by every package.
 *
 * Dependency rule: nothing in this package imports another workspace package,
 * the DOM, a worker or Node. Everything else may import this.
 *
 * Layout: `contracts/**`, `transport/**`, `types.ts`, `errors.ts`, `audio.ts`,
 * `settings.ts` and `export.ts` are the shared contracts; `exporters/**` holds
 * the serializers.
 */

export * from './types';
export * from './errors';
export * from './audio';
export * from './export';
export * from './settings';
export * from './exporters';

export * from './contracts/engine';
export * from './contracts/models';
export * from './contracts/whatsapp';
export * from './contracts/dump';
export * from './contracts/page-rpc';
export * from './contracts/inference-rpc';
export * from './contracts/ui-rpc';

export * from './transport/base64';
export * from './transport/chunking';
export * from './transport/rpc';
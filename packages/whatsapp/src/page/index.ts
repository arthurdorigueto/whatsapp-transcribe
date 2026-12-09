/** MAIN-world public surface used by `wa-bridge.content.ts`. */

export { mountPageBridge, type PageBridgeOptions } from './bridge';
export { installBlobHook, captureAudioForRow, readCachedBlob } from './blob-hook';
export { createModuleResolver } from './modules';
export { createBridgeChannel } from '../bridge/protocol';

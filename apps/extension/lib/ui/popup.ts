/**
 * Popup entry. The popup is the whole UI (there is no separate options page):
 * the first-run model card, then Transcrições, Modelos and Configurações.
 */

import { createBrowserQueueChannel } from '../auto-transcribe/browser-channel';
import './styles.css';
import { mountApp, type MountedApp } from './app';

function popupCache(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function mountPopup(root: HTMLElement): MountedApp {
  return mountApp(root, {
    queue: createBrowserQueueChannel(),
    cache: popupCache(),
  });
}

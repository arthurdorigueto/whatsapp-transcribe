/** Shared types for the popup views. */

import type { UiActions } from './ui-actions';
import type { AppState } from './state';

export interface ViewContext {
  readonly actions: UiActions;
  /** Empty host for dialogs; the controller owns it. */
  readonly overlay: HTMLElement;
}

export interface View {
  readonly el: HTMLElement;
  update(state: AppState): void;
}
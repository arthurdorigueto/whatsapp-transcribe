/**
 * Small presentational components shared by the views. Everything is built with
 * DOM nodes; user text is only ever assigned to `textContent`.
 */

import { clampFraction, formatPercent } from './format';
import { h } from './dom';
import type { InlineError } from './state';

export function badge(text: string, tone: 'accent' | 'success' | 'warning' | 'danger' | 'muted' = 'muted'): HTMLElement {
  return h('span', { class: `badge badge--${tone}`, text });
}

/**
 * Progress bar. A `null` fraction renders the indeterminate style: the browser
 * cannot estimate a model download or a chat walk yet.
 */
export function progressBar(
  fraction: number | null,
  options: { readonly label?: string; readonly tone?: 'accent' | 'danger' } = {},
): HTMLElement {
  const bar = h('span', { class: 'progress__bar' });
  const wrapper = h(
    'div',
    {
      class: 'progress',
      role: 'progressbar',
      ariaLabel: options.label ?? 'Progresso',
    },
    bar,
  );
  if (options.tone === 'danger') wrapper.classList.add('progress--danger');
  setProgress(wrapper, fraction);
  return wrapper;
}

/** Updates a bar made by `progressBar` in place (width and ARIA values only). */
export function setProgress(wrapper: HTMLElement, fraction: number | null): void {
  const value = clampFraction(fraction);
  const bar = wrapper.querySelector<HTMLElement>('.progress__bar');
  const indeterminate = value === null;
  wrapper.classList.toggle('progress--indeterminate', indeterminate);
  if (bar !== null) bar.style.width = indeterminate ? '' : `${(value * 100).toFixed(1)}%`;
  if (indeterminate) {
    wrapper.removeAttribute('aria-valuemin');
    wrapper.removeAttribute('aria-valuemax');
    wrapper.removeAttribute('aria-valuenow');
    wrapper.setAttribute('aria-valuetext', 'Em andamento');
  } else {
    wrapper.setAttribute('aria-valuemin', '0');
    wrapper.setAttribute('aria-valuemax', '100');
    wrapper.setAttribute('aria-valuenow', String(Math.round(value * 100)));
    wrapper.setAttribute('aria-valuetext', formatPercent(value) ?? '');
  }
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const id = control.id || `field-${Math.random().toString(36).slice(2, 9)}`;
  control.id = id;
  const labelEl = h('label', { class: 'field__label', text: label });
  labelEl.htmlFor = id;
  return h(
    'div',
    { class: 'field' },
    labelEl,
    control,
    hint !== undefined ? h('p', { class: 'field__hint', text: hint }) : null,
  );
}

export function card(title: string, ...children: (Node | string | null)[]): HTMLElement {
  return h(
    'section',
    { class: 'card' },
    h('h2', { class: 'card__title', text: title }),
    ...children.filter((child): child is Node | string => child !== null),
  );
}

export function emptyState(title: string, description: string): HTMLElement {
  return h(
    'div',
    { class: 'empty-state' },
    h('p', { class: 'empty-state__title', text: title }),
    h('p', { class: 'empty-state__text', text: description }),
  );
}

export interface ConfirmOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly danger?: boolean;
}

/**
 * Promise-based confirmation dialog rendered into `overlay`. Resolves `true`
 * only when the user confirms; Escape/backdrop resolve `false`.
 */
export function confirmDialog(overlay: HTMLElement, options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;

    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeydown);
      backdrop.remove();
      resolve(value);
    };

    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    };

    const cancel = h('button', {
      class: 'button button--secondary',
      type: 'button',
      text: options.cancelLabel ?? 'Cancelar',
      on: { click: () => finish(false) },
    });
    const confirm = h('button', {
      class: `button ${options.danger === true ? 'button--danger' : 'button--primary'}`,
      type: 'button',
      text: options.confirmLabel,
      on: { click: () => finish(true) },
    });

    const dialog = h(
      'div',
      { class: 'dialog', role: 'dialog', ariaLive: 'polite' },
      h('h2', { class: 'dialog__title', text: options.title }),
      h('p', { class: 'dialog__message', text: options.message }),
      h('div', { class: 'dialog__actions' }, cancel, confirm),
    );
    dialog.setAttribute('aria-modal', 'true');

    const backdrop = h(
      'div',
      {
        class: 'dialog-backdrop',
        on: {
          click: (event) => {
            if (event.target === backdrop) finish(false);
          },
        },
      },
      dialog,
    );

    overlay.append(backdrop);
    document.addEventListener('keydown', onKeydown);
    confirm.focus();
  });
}

export interface PromptOptions {
  readonly title: string;
  readonly message: string;
  readonly label: string;
  readonly initialValue?: string;
  readonly placeholder?: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
}

/** One-field dialog used for the "max voice notes" of a chat dump. */
export function promptDialog(overlay: HTMLElement, options: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeydown);
      backdrop.remove();
      resolve(value);
    };

    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(null);
      }
    };

    const input = h('input', {
      class: 'input',
      type: 'text',
      value: options.initialValue ?? '',
      placeholder: options.placeholder ?? '',
    });

    const dialog = h(
      'div',
      { class: 'dialog', role: 'dialog', ariaLive: 'polite' },
      h('h2', { class: 'dialog__title', text: options.title }),
      h('p', { class: 'dialog__message', text: options.message }),
      field(options.label, input),
      h(
        'div',
        { class: 'dialog__actions' },
        h('button', {
          class: 'button button--secondary',
          type: 'button',
          text: options.cancelLabel ?? 'Cancelar',
          on: { click: () => finish(null) },
        }),
        h('button', {
          class: 'button button--primary',
          type: 'button',
          text: options.confirmLabel,
          on: { click: () => finish(input.value) },
        }),
      ),
    );
    dialog.setAttribute('aria-modal', 'true');

    const backdrop = h(
      'div',
      {
        class: 'dialog-backdrop',
        on: {
          click: (event) => {
            if (event.target === backdrop) finish(null);
          },
        },
      },
      dialog,
    );

    overlay.append(backdrop);
    document.addEventListener('keydown', onKeydown);
    input.focus();
    input.select();
  });
}
/**
 * A quiet error line for the place where the action happened. Never floats.
 * "Tentar de novo" is offered only when trying again makes sense.
 */
export function inlineError(error: InlineError, onDone: () => void): HTMLElement {
  return h(
    'p',
    { class: 'inline-error', role: 'alert' },
    h('span', { class: 'inline-error__text', text: error.text }),
    h('button', {
      class: 'button button--quiet button--small',
      type: 'button',
      text: error.retry === undefined ? 'Fechar' : 'Tentar de novo',
      on: {
        click: () => {
          onDone();
          error.retry?.();
        },
      },
    }),
  );
}

/** A copy button that confirms inline ("Copiado") for a moment instead of a pop-up. */
export function copyButton(options: {
  readonly text: string;
  readonly title?: string;
  readonly className?: string;
  readonly copy: () => Promise<boolean>;
}): HTMLButtonElement {
  let timer: number | null = null;
  const button = h('button', {
    class: options.className ?? 'button button--quiet button--small',
    type: 'button',
    text: options.text,
    ...(options.title === undefined ? {} : { title: options.title }),
    on: {
      click: () => {
        void options.copy().then((copied) => {
          button.textContent = copied ? 'Copiado' : 'Não copiou';
          if (timer !== null) window.clearTimeout(timer);
          timer = window.setTimeout(() => {
            button.textContent = options.text;
            timer = null;
          }, 1_500);
        });
      },
    },
  });
  return button;
}

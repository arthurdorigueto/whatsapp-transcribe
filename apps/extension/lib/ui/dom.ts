/**
 * Tiny DOM helpers.
 *
 * Text always goes through `textContent`/`value`: transcript and chat text is
 * never inserted as HTML.
 */

export type Child = Node | string | number | null | undefined | false;

type EventMap = {
  click: MouseEvent;
  input: Event;
  change: Event;
  submit: SubmitEvent;
  keydown: KeyboardEvent;
};

export interface ElementProps {
  readonly class?: string;
  readonly text?: string;
  readonly title?: string;
  readonly type?: string;
  readonly name?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly id?: string;
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly selected?: boolean;
  /** Initial state of a `<details>`. */
  readonly open?: boolean;
  readonly min?: string | number;
  readonly max?: string | number;
  readonly step?: string | number;
  readonly rows?: number;
  readonly role?: string;
  readonly ariaLabel?: string;
  readonly ariaLive?: 'polite' | 'assertive' | 'off';
  readonly dataset?: Readonly<Record<string, string>>;
  readonly on?: {
    readonly [K in keyof EventMap]?: (event: EventMap[K]) => void;
  };
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: ElementProps = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);

  if (props.class !== undefined) element.className = props.class;
  if (props.text !== undefined) element.textContent = props.text;
  if (props.title !== undefined) element.title = props.title;
  if (props.id !== undefined) element.id = props.id;
  if (props.role !== undefined) element.setAttribute('role', props.role);
  if (props.ariaLabel !== undefined) element.setAttribute('aria-label', props.ariaLabel);
  if (props.ariaLive !== undefined) element.setAttribute('aria-live', props.ariaLive);

  if (element instanceof HTMLInputElement) {
    if (props.type !== undefined) element.type = props.type;
    if (props.name !== undefined) element.name = props.name;
    if (props.value !== undefined) element.value = props.value;
    if (props.placeholder !== undefined) element.placeholder = props.placeholder;
    if (props.min !== undefined) element.min = String(props.min);
    if (props.max !== undefined) element.max = String(props.max);
    if (props.step !== undefined) element.step = String(props.step);
    if (props.checked !== undefined) element.checked = props.checked;
  } else if (element instanceof HTMLTextAreaElement) {
    if (props.value !== undefined) element.value = props.value;
    if (props.placeholder !== undefined) element.placeholder = props.placeholder;
    if (props.rows !== undefined) element.rows = props.rows;
  } else if (element instanceof HTMLSelectElement) {
    if (props.name !== undefined) element.name = props.name;
    if (props.value !== undefined) element.value = props.value;
  } else if (element instanceof HTMLOptionElement) {
    if (props.value !== undefined) element.value = props.value;
    if (props.selected !== undefined) element.selected = props.selected;
  }

  if (props.open !== undefined && element instanceof HTMLDetailsElement) element.open = props.open;

  if (props.disabled !== undefined && 'disabled' in element) {
    (element as HTMLButtonElement).disabled = props.disabled;
  }

  if (props.dataset !== undefined) {
    for (const [key, value] of Object.entries(props.dataset)) element.dataset[key] = value;
  }

  if (props.on !== undefined) {
    for (const [event, handler] of Object.entries(props.on)) {
      if (handler) element.addEventListener(event, handler as EventListener);
    }
  }

  append(element, children);
  return element;
}

export function append(parent: Element, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(typeof child === 'string' || typeof child === 'number' ? `${child}` : child);
  }
}

export function clear(element: Element): void {
  element.replaceChildren();
}

/** Removes the element from the DOM when it is still attached. */
export function remove(element: Element | null): void {
  element?.remove();
}

/** Options for a `<select>`; `value: ''` marks the first/placeholder entry. */
export function options(
  entries: readonly { readonly value: string; readonly label: string; readonly disabled?: boolean }[],
): HTMLOptionElement[] {
  return entries.map((entry) =>
    h('option', {
      value: entry.value,
      text: entry.label,
      ...(entry.disabled === true ? { disabled: true } : {}),
    }),
  );
}

export function fillSelect(select: HTMLSelectElement, entries: readonly HTMLOptionElement[]): void {
  select.replaceChildren(...entries);
}

export function setBusy(button: HTMLButtonElement, busy: boolean, busyLabel?: string): void {
  if (busy) {
    if (button.dataset.label === undefined) button.dataset.label = button.textContent ?? '';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    if (busyLabel !== undefined) button.textContent = busyLabel;
    return;
  }
  button.disabled = false;
  button.removeAttribute('aria-busy');
  if (button.dataset.label !== undefined) {
    button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
}
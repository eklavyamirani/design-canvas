import type { SyncedElement } from '../../shared/protocol';
import { MAYA, PRIYA, SAM, YOU } from './cast';

// How the demo's panels name people and elements.

export function person(id: string): string {
  return id === YOU.id ? 'you' : ([MAYA, PRIYA, SAM].find((peer) => peer.id === id)?.name ?? 'someone');
}

export function personName(id: string): string {
  return capitalise(person(id));
}

export function possessive(id: string): string {
  return id === YOU.id ? 'yours' : `${person(id)}'s`;
}

export function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function truncate(text: string): string {
  const line = text.split('\n')[0];
  return line.length > 18 ? `${line.slice(0, 17)}…` : line;
}

// The text bound to each shape (its label), by the shape's id.
export function labelsOf(elements: Iterable<SyncedElement>): Map<string, string> {
  const labels = new Map<string, string>();
  for (const element of elements) {
    if (typeof element.containerId === 'string' && !element.isDeleted) {
      labels.set(element.containerId, String(element.text ?? ''));
    }
  }
  return labels;
}

// "rectangle “API”", "text “API”", "arrow".
export function nameOf(element: SyncedElement, labels: Map<string, string>): string {
  const type = String(element.type ?? 'element');
  if (type === 'text') return `text “${truncate(String(element.text ?? ''))}”`;
  const label = labels.get(element.id);
  return label === undefined ? type : `${type} “${truncate(label)}”`;
}

// "the rectangle “API”", "an ellipse": for sentences.
export function describe(id: string, elements: Map<string, SyncedElement>): string {
  const element = elements.get(id);
  if (!element) return 'a shape';
  const name = nameOf(element, labelsOf(elements.values()));
  if (name.includes('“')) return `the ${name}`;
  return `${/^[aeiou]/.test(name) ? 'an' : 'a'} ${name}`;
}

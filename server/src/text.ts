import type { BoardElement } from '../../shared/board.ts';

// Text sizes without a browser, to size the shapes Claude draws and to draw
// text in its pictures. Close to what the editor measures, not equal to it:
// the editor lays the text out again (layOut in src/collab/Collab.ts).

// Advance widths of Excalifont's ASCII characters from the space on, in
// thousandths of the font size (canvas measureText at 1000px).
const WIDTHS = [
  400, 314, 371, 783, 721, 928, 718, 218, 441, 402, 525, 550, 257, 411, 274, 561, 664, 427, 700, 608, 585, 618, 640, 558, 636,
  629, 264, 298, 550, 550, 550, 466, 829, 676, 761, 629, 780, 707, 661, 780, 573, 545, 569, 613, 543, 766, 632, 767, 698, 768,
  736, 622, 857, 730, 592, 786, 628, 564, 832, 472, 589, 497, 510, 670, 600, 576, 555, 504, 605, 537, 497, 555, 567, 244, 328,
  533, 225, 663, 526, 600, 537, 539, 412, 543, 553, 548, 525, 693, 591, 530, 572, 504, 299, 544, 669,
];

export function textWidth(text: string, fontSize: number): number {
  let sum = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    // CJK and emoji are about square; other scripts are close to Latin.
    sum += WIDTHS[code - 32] ?? (code >= 0x1100 ? 1000 : 620);
  }
  return (sum * fontSize) / 1000;
}

// Breaks lines at spaces, and words longer than a line anywhere.
export function wrap(text: string, fontSize: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      const joined = line ? `${line} ${word}` : word;
      if (textWidth(joined, fontSize) <= maxWidth) {
        line = joined;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const char of word) {
        if (line && textWidth(line + char, fontSize) > maxWidth) {
          lines.push(line);
          line = '';
        }
        line += char;
      }
    }
    lines.push(line);
  }
  return lines;
}

// How wide text in a container may be: Excalidraw's getBoundTextMaxWidth.
export function maxTextWidth(container: { type: string; width: number }, fontSize: number): number {
  switch (container.type) {
    case 'arrow':
      return Math.max(0.7 * container.width, 11 * fontSize);
    case 'ellipse':
      return Math.round((container.width / 2) * Math.SQRT2) - 10;
    case 'diamond':
      return Math.round(container.width / 2) - 10;
    default:
      return container.width - 10;
  }
}

// The lines of a text element as an editor shows them. Text that no editor
// has laid out yet may still be unwrapped.
export function textLines(text: BoardElement, container: BoardElement | undefined): string[] {
  const shown = String(text.text ?? '');
  if (!container || text.customData?.layout !== true) return shown.split('\n');
  const fontSize = Number(text.fontSize ?? 20);
  return wrap(String(text.originalText ?? shown), fontSize, maxTextWidth(container, fontSize));
}

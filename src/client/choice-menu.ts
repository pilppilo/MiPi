export interface ChoiceOption {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly title?: string;
}

export interface ChoiceGroup {
  readonly label: string;
  readonly options: readonly ChoiceOption[];
}

export function nextEnabledIndex(
  options: readonly ChoiceOption[],
  current: number,
  direction: 1 | -1,
): number {
  for (let step = 1; step <= options.length; step++) {
    const index = (current + step * direction + options.length) % options.length;
    if (!options[index]?.disabled) return index;
  }
  return -1;
}

export function matchTypeahead(
  options: readonly ChoiceOption[],
  query: string,
  startAfter: number,
): number {
  const letters = query.toLocaleLowerCase();
  const first = letters[0];
  const prefix = repeatedKey(letters) ? first : letters;
  if (prefix === undefined) return -1;
  for (let step = 1; step <= options.length; step++) {
    // `startAfter` can be below -1 (nothing active, then a second letter steps back one), so wrap it into range.
    const index = (((startAfter + step) % options.length) + options.length) % options.length;
    const option = options[index];
    if (option && !option.disabled && option.label.toLocaleLowerCase().startsWith(prefix)) {
      return index;
    }
  }
  return -1;
}

export function menuPosition(
  anchor: {
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
    readonly width: number;
  },
  viewport: { readonly width: number; readonly height: number },
  menuHeight: number,
) {
  const margin = 8;
  const gap = 4;
  const above = anchor.top - margin - gap;
  const below = viewport.height - anchor.bottom - margin - gap;
  const flip = below < menuHeight && above > below;
  const width = Math.max(0, Math.min(Math.max(anchor.width, 176), viewport.width - 2 * margin));
  return {
    placement: flip ? "above" : "below",
    style: {
      width,
      left: Math.max(margin, Math.min(anchor.right - width, viewport.width - margin - width)),
      top: flip ? undefined : Math.max(margin, anchor.bottom + gap),
      bottom: flip ? Math.max(margin, viewport.height - anchor.top + gap) : undefined,
      maxHeight: Math.max(0, flip ? above : below),
    },
  };
}

export const repeatedKey = (query: string): boolean =>
  [...query].every((letter) => letter === query[0]);

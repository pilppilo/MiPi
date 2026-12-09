/**
 * How Settings moves between pages (MIPI-130, "Behaviour settled before the build"). Each page is a history entry, so
 * the browser's Back, the phone's back gesture, the page's own back button and `Esc` all go back one page, and from
 * the Settings root they close Settings. Leaving an edit page that holds changes asks "Discard changes?" first.
 *
 * The shell (`SettingsPanel`) owns the history entries; each section owns its own pages (`usePages`), so its list's
 * state survives while an edit page is open above it. `PageStack` draws them: on a desktop the open page slides in
 * from the right; on a phone each page pushes over the one beneath it, which steps back under a shade.
 */
import {
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { CloseIcon } from "./marks.tsx";
import { ChevronBackIcon } from "./settings-ui.tsx";

export interface SettingsNav {
  /** A phone's sheet: every page has a bar, and a section's root page has Back to the Settings list. */
  readonly phone: boolean;
  /**
   * A page opened above the current one: one history entry, which `pop` takes off again. A page `within` an edit page
   * (its Bots, its Connection) shares that page's changes: going back from it never asks about them.
   */
  push(pop: () => void, options?: { readonly within?: boolean }): void;
  /** Back one page, through history. `discard` skips the question (after a save, a cancel). */
  back(options?: { readonly discard?: boolean }): void;
  /** The page `page` (its `useDirty` token) holds unsaved changes, or no longer does. */
  setDirty(page: symbol, dirty: boolean): void;
  /** Closes Settings from its root (the phone's ✕). */
  close(): void;
}

export const SettingsNavContext = createContext<SettingsNav | undefined>(undefined);

export const useSettingsNav = (): SettingsNav | undefined => useContext(SettingsNavContext);

/** A page a section opened, and the key it keeps for as long as it is open (and slides away). */
export interface OpenPage<Page> {
  readonly key: number;
  readonly page: Page;
}

/**
 * A section's own pages above its list. Without a shell around it (a test renders a section alone) Back simply takes
 * the top page off. Each page opened gets a key of its own, so one opened again while the last slides away is a new
 * page, not the old one's state (MIPI-130 review).
 */
export function usePages<Page>(): {
  readonly pages: readonly OpenPage<Page>[];
  readonly open: (page: Page) => void;
  readonly back: (options?: { readonly discard?: boolean }) => void;
} {
  const nav = useSettingsNav();
  const [pages, setPages] = useState<readonly OpenPage<Page>[]>([]);
  const next = useRef(0);
  const pop = (): void => setPages((current) => current.slice(0, -1));
  return {
    pages,
    open: (page) => {
      next.current += 1;
      const key = next.current;
      setPages((current) => [...current, { key, page }]);
      nav?.push(pop);
    },
    back: (options) => (nav === undefined ? pop() : nav.back(options)),
  };
}

/** A section's page in a `PageStack`, under the key it was opened with. */
export const keyedPage = (key: number | string, node: ReactNode): ReactNode => (
  <Fragment key={key}>{node}</Fragment>
);

/**
 * An edit page's own pages (Bots, Sites, Connection), which may open pages of their own: each is a history entry within
 * the edit page, so Back from one returns to the page beneath without asking about the edit page's changes.
 */
export function useSubPage<Key extends string>(): {
  /** The page shown, if any. */
  readonly page: Key | undefined;
  /** Every page open, bottom first. */
  readonly stack: readonly Key[];
  readonly open: (page: Key) => void;
  /** Brings `page` up unless it is open already (a check failed on it). */
  readonly show: (page: Key) => void;
  readonly back: () => void;
} {
  const nav = useSettingsNav();
  const [stack, setStack] = useState<readonly Key[]>([]);
  // The stack as of the last change, not the last render: two checks failing in one submit each ask for their page
  // before React renders again, and the second must see the first (MIPI-130 review).
  const live = useRef<readonly Key[]>(stack);
  const pop = (): void => {
    live.current = live.current.slice(0, -1);
    setStack(live.current);
  };
  const open = (next: Key): void => {
    live.current = [...live.current, next];
    setStack(live.current);
    nav?.push(pop, { within: true });
  };
  return {
    page: stack.at(-1),
    stack,
    open,
    show: (next) => {
      // Open already (shown, or under a page of its own): another entry would only duplicate it.
      if (!live.current.includes(next)) open(next);
    },
    back: () => (nav === undefined ? pop() : nav.back()),
  };
}

/**
 * An edit page and its own pages, all kept mounted: the fields on a page not shown still belong to the form (a
 * `FormData` read, a check). A field that fails its check on a page not shown brings that page up.
 */
export function SubPages<Key extends string>({
  stack,
  main,
  pages,
  onReveal,
}: {
  readonly stack: readonly Key[];
  readonly main: ReactNode;
  readonly pages: readonly (readonly [Key, ReactNode])[];
  /** A field on `page` failed its check while hidden. */
  readonly onReveal?: (page: Key) => void;
}) {
  const top = stack.at(-1);
  const [depth, setDepth] = useState(stack.length);
  const [returned, setReturned] = useState(false);
  if (depth !== stack.length) {
    setDepth(stack.length);
    setReturned(stack.length < depth);
  }
  const state = (key: Key | undefined): string => {
    if (key === top) {
      if (returned) return "is-top is-returned";
      return key === undefined ? "is-top" : "is-top is-pushed";
    }
    return key === undefined || stack.includes(key) ? "is-under" : "";
  };
  return (
    <div className="settings-stack settings-fill">
      <div className={`settings-page ${state(undefined)}`} inert={top !== undefined}>
        {main}
      </div>
      {pages.map(([key, node]) => (
        <div
          key={key}
          className={["settings-page", state(key)].filter(Boolean).join(" ")}
          hidden={!stack.includes(key)}
          inert={top !== key}
          onInvalidCapture={(event) => {
            if (top === key) return;
            event.currentTarget.hidden = false;
            onReveal?.(key);
          }}
        >
          {node}
        </div>
      ))}
    </div>
  );
}

/**
 * Reports the page's unsaved changes to the shell while it is open. Under a token of its own: a page still sliding
 * away when it unmounts clears only its own changes, never those of a page opened meanwhile (MIPI-130 review).
 */
export function useDirty(dirty: boolean): void {
  // The shell's nav is a new object each render: only a change of `dirty` reports again, so a Discard sticks.
  const current = useSettingsNav();
  const nav = useRef(current);
  nav.current = current;
  const [page] = useState(() => Symbol("settings page"));
  useEffect(() => {
    nav.current?.setDirty(page, dirty);
    return () => nav.current?.setDirty(page, false);
  }, [dirty]);
}

/**
 * The page holding unsaved changes after `page` reports: itself when it has some; otherwise whoever held them before,
 * unless that was itself. A page sliding away can't clear a newer page's changes.
 */
export function dirtyAfter(
  current: symbol | undefined,
  page: symbol,
  dirty: boolean,
): symbol | undefined {
  if (dirty) return page;
  return current === page ? undefined : current;
}

/** A level's key in a `PageStack`: the key it was given, else its place. */
export function levelKey(level: ReactNode, index: number): string {
  return isValidElement(level) && level.key !== null ? `key:${level.key}` : `at:${index}`;
}

type Direction = "none" | "forward" | "back";

const reducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Pages over pages: the last is shown, the ones beneath stay mounted (their state, their scroll) and, on a phone,
 * visible under a shade. A page going away stays a moment longer, for its slide out.
 */
export function PageStack({
  children,
  className,
}: {
  readonly children: readonly ReactNode[];
  readonly className?: string;
}) {
  const levels = children;
  const [count, setCount] = useState(levels.length);
  const [direction, setDirection] = useState<Direction>("none");
  const [leaving, setLeaving] = useState<readonly ReactNode[]>([]);
  const last = useRef<readonly ReactNode[]>(levels);
  if (count !== levels.length) {
    setCount(levels.length);
    setDirection(levels.length > count ? "forward" : "back");
    setLeaving(
      levels.length < count && !reducedMotion() ? last.current.slice(levels.length, count) : [],
    );
  }
  useEffect(() => {
    last.current = levels;
  });
  useEffect(() => {
    if (leaving.length === 0) return;
    const timer = window.setTimeout(() => setLeaving([]), 320);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  const top = levels.length - 1;
  // Each level under its own key, so a page sliding away is never mistaken for one opened in its place.
  const shown = new Set(levels.map(levelKey));
  const sliding = leaving.filter((level, at) => !shown.has(levelKey(level, levels.length + at)));
  return (
    <div className={["settings-stack", className ?? ""].filter(Boolean).join(" ")}>
      {[...levels, ...sliding].map((level, index) => {
        const state =
          index > top
            ? "is-leaving"
            : index < top
              ? "is-under"
              : direction === "forward" && index > 0
                ? "is-top is-pushed"
                : direction === "back"
                  ? "is-top is-returned"
                  : "is-top";
        return (
          <div
            key={levelKey(level, index)}
            className={`settings-page ${state}`}
            inert={index !== top}
            aria-hidden={index !== top ? true : undefined}
          >
            {level}
          </div>
        );
      })}
    </div>
  );
}

/**
 * A page's head and body. On a desktop: "‹ Back" above the title, the title (`22px`), and its actions on the right.
 * On a phone: a bar with Back (or ✕ at the root) on the left, the title centred, and its action on the right.
 */
export function Page({
  title,
  backLabel,
  onBack,
  root = false,
  actions,
  wide = false,
  children,
}: {
  readonly title: ReactNode;
  /** The page beneath it ("Vault"); none on a section's own page on a desktop. */
  readonly backLabel?: string;
  /** Back, when it isn't the shell's history (a test, or a page with nothing beneath). */
  readonly onBack?: () => void;
  /** The Settings list on a phone: ✕ closes Settings instead of Back. */
  readonly root?: boolean;
  readonly actions?: ReactNode;
  /** Diagnostics: the wider column. */
  readonly wide?: boolean;
  readonly children: ReactNode;
}) {
  const nav = useSettingsNav();
  const phone = nav?.phone ?? false;
  // A section's own page has Back to the Settings list only on a phone.
  const back = backLabel ?? (phone && !root ? "Settings" : undefined);
  const goBack = onBack ?? (() => nav?.back());
  return (
    <section className={wide ? "ui-page ui-page--wide" : "ui-page"}>
      <header className="ui-page-head">
        {root ? (
          <button
            type="button"
            className="ui-bar-button ui-page-close"
            aria-label="Close settings"
            onClick={() => nav?.close()}
          >
            <CloseIcon />
          </button>
        ) : back === undefined ? null : (
          <button type="button" className="ui-back" aria-label={`Back to ${back}`} onClick={goBack}>
            <ChevronBackIcon />
            <span className="ui-back-label">{back}</span>
          </button>
        )}
        <h2 className="ui-page-title">{title}</h2>
        {actions === undefined ? null : <div className="ui-page-actions">{actions}</div>}
      </header>
      <div className="ui-page-body">{children}</div>
    </section>
  );
}

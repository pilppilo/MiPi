import { useEffect } from "react";

/** The iOS visual viewport shrinks above its keyboard even when the layout viewport doesn't. */
export function usePhoneViewport(phone: boolean): void {
  useEffect(() => {
    const view = window.visualViewport;
    if (!phone || view === null || view === undefined) return;
    const root = document.documentElement;
    const update = (): void => {
      if (view.scale !== 1) return;
      root.style.setProperty("--vh", view.height + "px");
      root.style.setProperty("--top", view.offsetTop + "px");
      root.classList.toggle("has-keyboard", window.innerHeight - view.height > 80);
    };
    update();
    view.addEventListener("resize", update);
    view.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      view.removeEventListener("resize", update);
      view.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      root.style.removeProperty("--vh");
      root.style.removeProperty("--top");
      root.classList.remove("has-keyboard");
    };
  }, [phone]);
}

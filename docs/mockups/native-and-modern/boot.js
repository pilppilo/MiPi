// A preview page may not change its own address, so the app's links live in memory here.
{
  if (window.name === "device") document.documentElement.classList.add("in-device");
  const here = { pathname: "/", search: "", hash: "", href: "https://preview.invalid/" };
  window.__place = here;
  const go = (url) => {
    const to = new URL(url ?? "", here.href);
    Object.assign(here, { pathname: to.pathname, search: to.search, hash: to.hash, href: to.href });
  };
  for (const name of ["pushState", "replaceState"]) {
    const real = history[name].bind(history);
    history[name] = (state, title, url) => {
      go(url);
      real({ ...state, __place: here.href }, title);
    };
  }
  history.replaceState(null, "");
  addEventListener("popstate", (event) => go(event.state?.__place), true);
}

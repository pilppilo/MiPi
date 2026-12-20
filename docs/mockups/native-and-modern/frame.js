// On a phone, opened directly: the app itself, full screen. Anywhere else: the app in a phone or on a PC.
if (innerWidth < 600 && window.top === window && matchMedia("(pointer: coarse)").matches)
  location.replace("app.html");
else {
  const SIZES = { device: [393, 852], desktop: [1320, 820] };
  const stage = document.querySelector("main");
  const picks = [...document.querySelectorAll("nav button")];
  let shown;
  const fit = () => {
    const [width, height] = SIZES[shown];
    const scale = Math.min(1, (stage.clientWidth - 28) / width, (stage.clientHeight - 28) / height);
    stage.style.setProperty("--fit", scale);
  };
  const show = (kind) => {
    shown = kind;
    for (const pick of picks) pick.setAttribute("aria-pressed", pick.value === kind);
    const frame = document.createElement("iframe");
    frame.title = kind === "device" ? "MiPi on a phone" : "MiPi on a PC";
    // The name tells the app to draw a phone's status bar.
    frame.name = kind;
    [frame.width, frame.height] = SIZES[kind];
    frame.src = "app.html";
    stage.replaceChildren(frame);
    fit();
  };
  for (const pick of picks) pick.onclick = () => pick.value !== shown && show(pick.value);
  addEventListener("resize", fit);
  // The newest drawing first, where there is room for it.
  show(matchMedia("(pointer: coarse)").matches ? "device" : "desktop");
}

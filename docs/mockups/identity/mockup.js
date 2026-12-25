/** Mockup only, never port: fills each screen's `{{ holes }}`, `<sc-for>` lists and `onClick`s from its `Component`. */
const screenRoot = document.getElementById("screen");
const lookUp = (scope, path) =>
  path
    .trim()
    .split(".")
    .reduce((value, key) => value?.[key], scope);
const fill = (text, scope) => text.replace(/{{(.*?)}}/g, (_, path) => lookUp(scope, path));
const bare = (hole) => hole.replace(/[{}]/g, "");

function bind(node, scope, updates) {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.data;
    if (text.includes("{{")) updates.push(() => (node.data = fill(text, scope())));
    return;
  }
  if (node.tagName === "SC-FOR") {
    const list = bare(node.getAttribute("list"));
    const name = node.getAttribute("as");
    const template = [...node.childNodes].map((child) => child.cloneNode(true));
    node.replaceChildren();
    node.style.display = "contents";
    lookUp(scope(), list).forEach((_, i) => {
      for (const child of template) {
        const copy = child.cloneNode(true);
        node.append(copy);
        bind(copy, () => ({ ...scope(), [name]: lookUp(scope(), list)[i] }), updates);
      }
    });
    return;
  }
  for (const { name, value } of Array.from(node.attributes ?? [])) {
    if (!value.includes("{{")) continue;
    if (name === "onclick") {
      node.removeAttribute(name);
      node.addEventListener("click", () => lookUp(scope(), bare(value))());
      continue;
    }
    let shown;
    updates.push(() => {
      const next = fill(value, scope());
      if (next !== shown) node.setAttribute(name, (shown = next));
    });
  }
  for (const child of Array.from(node.childNodes)) bind(child, scope, updates);
}

// oxlint-disable-next-line no-undef -- each screen declares it
const component = new Component();
let values = component.renderVals();
const updates = [];
bind(screenRoot, () => values, updates);
const refresh = () => {
  values = component.renderVals();
  for (const update of updates) update();
};
component.setState = (state) => {
  component.state = { ...component.state, ...state };
  refresh();
};
refresh();
component.componentDidMount();

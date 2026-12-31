// The link from the command line to the browser. Its secret half is in the fragment, which no server or log sees. The
// link alone opens nothing: the page asks for the code that only the terminal shows.

export const setupLink = (address, expires, ticket) => `${address}/setup#${expires}.${ticket}`;

/** The link's half, taken out of the address bar and the history before anything else loads. Undefined without one. */
export function takeSetupLink({ location, history }, address) {
  const url = new URL(location.href);
  if (url.origin !== address || url.pathname !== "/setup" || url.hash === "") return undefined;
  history.replaceState(null, "", "/setup");
  return url.hash.slice(1);
}

// Without letters and digits that look alike.
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 40 random bits. A guess needs the link too and is checked by the server alone, so an hour is far too short. */
export const makeCode = (bytes) => Array.from(bytes, (byte) => LETTERS[byte % 32]).join("");
/** What someone typed, as it was made. */
export const readCode = (text) =>
  text
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");

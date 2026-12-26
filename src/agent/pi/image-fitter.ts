/**
 * Pi's image fitter for Workers. In a file of its own because it imports a `.wasm` module as Workers do, which plain Node
 * can't: the eval scripts load the harness in Node, and it needs the rest of `images.ts`.
 */
export { createCloudflarePiImages } from "@earendil-works/pi-durable/images/pi-images/cloudflare";

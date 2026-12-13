# MIPI-155 image spike

Local workerd, Pi Durable 1.8.0, baseline 1711421. Run the retained checks with
`pnpm test test/image-spike.test.ts`. They exercise the Cloudflare processor and a faux provider on Durable Object SQLite.
They do not enable image uploads.

## Findings

- Throwing from beforeRequest still sent the original image. Returning replacement messages changed the request while preserving history. Pi builds active context before this hook. Bound admission separately from provider dispatch.
- Four copies of a noisy progressive JPEG fitted to 3,441,920 base64 bytes in total. Four copies of a partially noisy lossless WebP fitted to 3,978,672. Both exceeded the proposed 3 MiB message limit while each image fit individually.
- On separate 2560-square fixtures, WASM linear memory reached 51,118,080 bytes for progressive JPEG and 47,251,456 for lossless WebP. This excludes JavaScript and other isolate allocations.
- A synthetic mixed inbox serialized to 4,394,651 bytes. SQLite held a 12-byte base and two 2,197,343-byte deltas. Budget the prospective document for later base rewrites.
- Ten synthetic 3 MiB user entries produced a 31,460,505-character reconnect event. With twenty entries and a watch minimum of two and maximum of three, the initial event still contained 6,292,319 characters. Project display data before serialization and bound raw reads.
- In the overflow experiment the summary request omitted both images. The next request included the recent image and omitted the older one. Compaction cannot guarantee an empty image budget.

## Still open

The large synthetic measurements above came from disposable local probes. Before web implementation, measure staging isolate headroom under concurrent uploads and reads, verify both live OpenCode Go request formats, and establish an active-context limit. No staging memory or provider result is implied by the local checks.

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

## Staging evidence for Milestone 0

The disposable branch used Pi Durable 1.8.0 on `mipi-staging`, with an admin-only WebSocket and a separate Durable Object. Its synthetic database was cleared between cases. No image was sent from an owner conversation. The probe exercised Pi directly, without the web composer or MiPi's full agent composition.

[First run](https://github.com/pilppilo/MiPi/actions/runs/49054504799) was invalid. Clearing the disposable database with the normal harness open caused harness failures. All sockets closed with 1006. The next run closed that harness first. Read the case results in the Health check logs. Workflow success alone only confirms deployment.

### Live recognition and fitting

In the [corrected run](https://github.com/pilppilo/MiPi/actions/runs/49054946397), both models named the two solid colors in order (red, blue) from a synthetic PNG. `deepseek-v4.1-flash` used `openai-completions` and `qwen3.8-flash` used `anthropic-messages`. Each finished with `stop`. These small requests establish format compatibility only.

Each input was 2560 × 2560. The progressive JPEG was noisy throughout. The lossless WebP and PNG had a noisy band against a solid background. Each burst repeated one file four times in a single frame. The same processor fitted the images sequentially to 1568 × 1568 and 1 MiB per image.

| Format | Input bytes each | Single fitted base64 bytes | Four fitted base64 bytes | Four-image frame bytes |
| ------ | ---------------: | -------------------------: | -----------------------: | ---------------------: |
| JPEG   |        1,964,096 |                    860,024 |                3,440,096 |             10,475,239 |
| WebP   |        2,037,628 |                  1,003,140 |                4,012,560 |             10,867,415 |
| PNG    |        2,056,842 |                  1,003,288 |                        — |                      — |

All singles were appended. Both bursts exceeded 3 MiB and were rejected before append. The latest entry ID and serialized inbox length (12 bytes) stayed unchanged. This tests the probe's admission order. Queued submissions and competing reservations still need implementation tests.

Cloudflare reported about 2,302 ms of Durable Object CPU for the JPEG burst socket and 786 ms for WebP. The client saw replies in 2,994 and 1,272 ms respectively. The runner then terminated the sockets. Neither elapsed time nor successful completion measures peak heap or free memory.

### Large histories

Each synthetic user entry contained three 1 MiB base64 strings. The follow-up used a faux provider so no synthetic history left staging. With two tabs and a reconnect, a watch window of two to three entries and a two-entry raw scan produced these results.

| Entries | Raw view bytes | Projected watch reply bytes | Projected page bytes | Search with default reads |
| ------: | -------------: | --------------------------: | -------------------: | ------------------------- |
|      10 |      6,292,308 |                         886 |                2,746 | 10 matches                |
|      20 |      6,292,310 |                         888 |                5,426 | Socket closed with 1006   |

Both pages included a jump to the oldest entry. At 10 entries the privacy scan and follow-up completed and the observers received updates. At 20 the disconnect interrupted the run during search. The available telemetry did not establish the cause.

In the [bounded retest](https://github.com/pilppilo/MiPi/actions/runs/49055442026), the probe capped search and privacy scans at two raw entries per read and serialized all model messages together. With 20 large entries plus a text update, two tabs and a reconnect, both observers received updates, the projected page took 5,546 bytes, search returned 20 hits and the privacy scan finished. The follow-up socket closed with 1006. An independent 20-entry follow-up with one observer also disconnected. Both 10-entry follow-ups succeeded with about 31.46 MB of serialized messages.

With simultaneous page and four-JPEG requests, the page returned first and the burst was rejected. Follow-up succeeded with one and four large entries but disconnected with two. The runner sent the requests concurrently, but the probe serialized work. This is not evidence that parallel fitting is safe. The mixed outcomes rule out inferring a reliable active limit from a single successful large request.

### Proposed limits for review

The [reduced-budget run](https://github.com/pilppilo/MiPi/actions/runs/49056056802) kept 20 entries in SQLite. A synthetic context boundary at the newest entry left the older 19 available for history reads. This simulated a short active context without testing compaction. The probe tracked active bytes from the known seed and fitted sizes.

All six cases completed two-tab reconnect, a page and jump, 20 search hits, a privacy scan, a four-image frame refusal, a single upload alongside a page request, observer updates and a whole-context faux follow-up. Three JPEG and two WebP trials started with 2 MiB active and finished at 2,957,616 and 3,100,260 active base64 bytes respectively. Starting at exactly 3 MiB, the PNG trial refused the additional image with no change to the latest entry ID or inbox length. The follow-up still succeeded.

For Milestone 1 review, I recommend these starting limits.

- Allow up to four files sharing **2 MiB decoded per submission**. Reject over-budget input before fitting. The probe discarded frames over 2,867,200 characters before parsing. That threshold covered the synthetic command only. Size the real frame for the encoded aggregate plus bounded text and envelope overhead, and preserve the existing non-image command limits.
- Cap **active image base64 at 3 MiB total**, including queued and reserved bytes. Refuse before admission when full. Keep the separate dispatch guard. The probe did not exercise real concurrent reservations, inherited images, plug results or large live provider requests.
- Use at most two raw entries per read for history, search and privacy checks. Project immediately. Keep the watch window at two to three entries. Serialize fitting across tabs.

These are candidates for owner review. No numeric isolate headroom was observable and the disconnects remain unexplained. Retest with the full agent before enabling uploads. The [normal staging deployment](https://github.com/pilppilo/MiPi/actions/runs/49056084645) uses main without the probe.

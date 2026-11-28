import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const built = (name: string) =>
  readFileSync(new URL(`../dist/client/${name}`, import.meta.url), "utf8");
const headers = built("_headers");
assert.equal(headers, readFileSync(new URL("../public/_headers", import.meta.url), "utf8"));
assert.match(headers, /^\/\*\r?\n\s*Content-Security-Policy:/);
const policy = headers.match(/Content-Security-Policy:\s*([^\r\n]+)/)?.[1];
assert.ok(policy);
assert.deepEqual(
  policy.split(";").map((part) => part.trim()),
  [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "style-src-elem 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self' wss: ws:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ],
);

const html = built("index.html");
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
assert.ok(scripts.length > 0, "The built SPA must load its script");
for (const [, attrs, contents] of scripts) {
  assert.match(attrs, /\bsrc=["']\/assets\/[^"'\s]+["']/);
  assert.equal(contents.trim(), "", "The built SPA must not use inline script");
}
assert.doesNotMatch(
  html,
  /<style\b|\son\w+\s*=/i,
  "The built SPA must not use inline styles or handlers",
);

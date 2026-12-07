import { describe, expect, it } from "vitest";
import { baseUrlRefusal, under } from "../src/extensions/optional/bitwarden/client.ts";

describe("Bitwarden HTTP helpers", () => {
  it("preserves self-hosted base paths with or without a trailing slash", () => {
    expect(under("https://vault.example.com/identity", "connect/token")).toBe(
      "https://vault.example.com/identity/connect/token",
    );
    expect(under("https://vault.example.com/api/", "sync")).toBe(
      "https://vault.example.com/api/sync",
    );
  });

  it("refuses unsafe base URLs", () => {
    expect(baseUrlRefusal("https://api.bitwarden.eu")).toBeUndefined();
    expect(baseUrlRefusal("http://api.bitwarden.eu")).toBe("the URL must use https");
    expect(baseUrlRefusal("https://10.0.0.1")).toMatch(/IP/);
    expect(baseUrlRefusal("https://localhost")).toBeDefined();
    expect(baseUrlRefusal("https://user:pw@api.bitwarden.eu")).toMatch(/username/);
    expect(baseUrlRefusal("https://api.bitwarden.eu/?x=1")).toBe(
      "the URL can't have a query or fragment",
    );
    expect(baseUrlRefusal("not a url")).toBe("the value isn't a URL");
  });
});

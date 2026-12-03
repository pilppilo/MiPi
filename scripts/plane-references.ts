export function references(prefix: string, title: string, branch: string, body: string): string[] {
  if (!/^[A-Z][A-Z0-9]*$/i.test(prefix)) throw Error("Invalid project identifier");
  const token = "\\b(" + prefix + "-\\d+)\\b";
  const matches = (text: string, pattern: string) =>
    Array.from(text.matchAll(new RegExp(pattern, "gi")), (m) => m[1]!.toUpperCase());
  return [
    ...new Set([
      ...matches(title, token),
      ...matches(branch, token),
      ...matches(
        body,
        "\\b(?:implements?|fix(?:es|ed)?|clos(?:e|es|ed)|resolv(?:e|es|ed))(?:\\s*:\\s*|\\s+)" +
          "(?:\\[|`)?" +
          token,
      ),
    ]),
  ];
}

import { ownerTimeZone, zonedMoment } from "./when.ts";

const formats = new Map<string, Intl.DateTimeFormat>();

/** The owner's calendar day, shared by the run, spend and memory-pass caps. */
export function capDay(now: number, timeZone?: string): string {
  const zone = ownerTimeZone(timeZone);
  let format = formats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    if (formats.size >= 32) formats.delete(formats.keys().next().value!);
    formats.set(zone, format);
  }
  return format.format(now);
}

/** A second past local midnight, including days shorter or longer than 24 hours. */
export function afterNextMidnight(now: number, timeZone?: string): number {
  const zone = ownerTimeZone(timeZone);
  const [year, month, day] = capDay(now, zone).split("-").map(Number) as [number, number, number];
  return zonedMoment(year, month, day + 1, 0, 0, zone) + 1_000;
}

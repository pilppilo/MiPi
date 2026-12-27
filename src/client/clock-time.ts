/** A moment as the clock says it, without a count that ticks: what cards and plans show. */
export const isSameDay = (at: number, now: number = Date.now()): boolean =>
  new Date(now).toDateString() === new Date(at).toDateString();

/** "2:14 PM" today, "Dec 26, 2:14 PM" on any other day. */
export function clockTime(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return isSameDay(at, now)
    ? time
    : `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

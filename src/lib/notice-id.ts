/**
 * A day's notice id. Doors drop an id they still remember, so after a changed cap made room again the same day's next
 * notice carries its generation.
 */
export const noticeId = (kind: string, day: string, generation: number | undefined): string =>
  generation === undefined || generation === 0 ? `${kind}:${day}` : `${kind}:${day}:${generation}`;

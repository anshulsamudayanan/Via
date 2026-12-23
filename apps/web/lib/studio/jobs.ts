/** Waiting for what the server works out in the background. */

import { ApiError } from "@via/api-client";

const POLL_MS = [400, 700, 1000, 1500, 2000];

/** Before asking for the (k+1)th time whether something is done. */
const pause = (k: number) => new Promise((resolve) => setTimeout(resolve, POLL_MS[Math.min(k, POLL_MS.length - 1)]));

/** Whether the same request may work later. After signing in again in another tab, for instance. */
export const temporary = (err: unknown) => err instanceof ApiError && (err.isNetworkError || err.status >= 500 || err.status === 429 || err.status === 401);

/** Asks again and again until the answer is about something that is over. Null: nobody waits for it any more. */
export async function untilDone<A>(ask: () => Promise<A>, done: (answer: A) => boolean, wanted: () => boolean): Promise<A | null> {
  for (let k = 0; wanted(); k++) {
    await pause(k);
    try {
      const answer = await ask();
      if (done(answer)) return wanted() ? answer : null;
    } catch (err) {
      if (!temporary(err)) throw err;
    }
  }
  return null;
}

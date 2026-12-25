/** How coordinates are told to people: the way the board's own tool counts them. */

import type { YAxis } from "@via/types";

/** VIA counts Y down. EAGLE and IPC-2581 count it up, and call the same place by the other sign. */
export const yShown = (y: number, axis: YAxis | undefined): number => (axis === "up" ? 0 - y : y);

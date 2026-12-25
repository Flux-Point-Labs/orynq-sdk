import { readTime } from "./restriction-model.js";

/** The host's `now` in uint64 Unix seconds, or the system clock without one. Throws once it moves backward. */
export function hostClock(host: { readonly now?: () => bigint }): () => bigint {
  let last = 0n;
  return () => {
    const time = readTime(host.now ? host.now() : BigInt(Math.floor(Date.now() / 1000)), "host clock is not a uint64 Unix time");
    if (time < last) throw new Error("host clock moved backward");
    last = time;
    return time;
  };
}

import { readTime } from "./restriction-model.js";

/** The host's clock in uint64 Unix seconds, the system clock unless `now` is given. Throws once it moves backward. */
export function hostClock(now = () => BigInt(Math.floor(Date.now() / 1000))): () => bigint {
  let last = 0n;
  return () => {
    const time = readTime(now(), "host clock is not a uint64 Unix time");
    if (time < last) throw new Error("host clock moved backward");
    last = time;
    return time;
  };
}

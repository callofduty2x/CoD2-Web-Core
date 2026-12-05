/**
 * The first index in `[lo, hi)` whose value is over `x` (`hi`: none), by bisection of values sorted ascending: one
 * past the last value at or before `x`.
 */
export function upperBound(values: ArrayLike<number>, x: number, lo = 0, hi = values.length): number {
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (values[mid] <= x) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

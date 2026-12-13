/** Prefix offsets for measured rows; unseen rows use an estimated summary height. */
export function haRowOffsets(ids: string[], heights: ReadonlyMap<string, number>, estimate = 54): number[] {
    const offsets = [0];
    for (const id of ids) {
        offsets.push(offsets[offsets.length - 1] + (heights.get(id) ?? estimate));
    }

    return offsets;
}

/** Render the viewport plus a few rows on either side, including tall expanded rows. */
export function haVisibleRows(offsets: number[], scrollTop: number, viewportHeight: number, overscan = 5) {
    const count = offsets.length - 1;
    const total = offsets[count];
    const top = Math.max(0, Math.min(scrollTop, total - viewportHeight));
    const rowAt = (position: number) => {
        let low = 0;
        let high = count;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (offsets[middle + 1] <= position) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        return low;
    };
    const start = Math.max(0, rowAt(top) - overscan);
    const end = Math.min(count, rowAt(top + viewportHeight) + 1 + overscan);

    return { start, end, top: offsets[start], total };
}

/**
 * "Did you mean" hints for typos in manifests.
 * @module Suggestions
 * @category Utilities
 */

// Edit distance where swapping two neighbouring letters counts as one edit
// (optimal string alignment), so "emial" is one edit from "email".
function distance(a: string, b: string): number {
    const d: number[][] = [];
    for (let i = 0; i <= a.length; i++) {
        d.push([i]);
        for (let j = 1; j <= b.length; j++) d[i].push(i === 0 ? j : 0);
    }
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
            }
        }
    }
    return d[a.length][b.length];
}

/**
 * The closest known name, if it is close enough to be a typo.
 */
export function suggest(name: string, known: Iterable<string>): string | null {
    let best: string | null = null;
    let bestDistance = Infinity;
    for (const candidate of Array.from(known)) {
        const d = distance(name.toLowerCase(), candidate.toLowerCase());
        if (d < bestDistance) { best = candidate; bestDistance = d; }
    }
    const limit = Math.max(1, Math.floor(name.length / 3));
    return bestDistance <= limit ? best : null;
}

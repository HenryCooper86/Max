package io.github.henrycooper86.max

/**
 * The shortest sublist of [steps] found that still [fails] (delta debugging): used by the seeded
 * interleaving tests to turn a failing random sequence into a regression test.
 */
internal fun <T> shrink(steps: List<T>, fails: (List<T>) -> Boolean): List<T> {
    var current = steps
    var parts = 2
    while (current.size >= 2) {
        val chunk = (current.size + parts - 1) / parts
        var reduced = false
        for (i in 0 until parts) {
            val candidate = current.filterIndexed { j, _ -> j / chunk != i }
            if (candidate.isNotEmpty() && fails(candidate)) { current = candidate; parts = maxOf(parts - 1, 2); reduced = true; break }
        }
        if (!reduced) { if (parts >= current.size) break; parts = minOf(current.size, parts * 2) }
    }
    return current
}

/** Where a long series of seeds starts (`MAX_CRASH_SEQUENCES_FROM`), so it can be run in parts. */
internal fun seriesStart(): Int = System.getenv("MAX_CRASH_SEQUENCES_FROM")?.toIntOrNull() ?: 0

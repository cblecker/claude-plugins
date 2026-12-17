import { oneLine } from './text'

// Collection warnings, shared by prepare (which records them on the run) and the
// board (which derives the total-failure ones from the run's flags and drops a
// repeat by exact match). `read` is how many items were read before the failure.
const why = (reason: string | undefined): string => (reason ? ` (${oneLine(reason, 160)})` : '')

export const threadsWarning = (read: number, reason?: string): string =>
  read
    ? `Review threads may be incomplete${why(reason)}.`
    : `Existing review threads could not be collected${why(reason)}, so overlap classification and verdicts on your earlier threads are unavailable, and recommended findings may duplicate existing comments.`
export const reviewsWarning = (read: number, reason?: string): string =>
  read
    ? `Your earlier reviews could not be read completely${why(reason)}.`
    : `Your submitted reviews could not be read${why(reason)}, so asks made only in a review summary are not checked.`

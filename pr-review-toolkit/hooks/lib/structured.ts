import type { CompleteRequest, Io } from './io'
import { parseModelJson } from './json'
import { errorMessage } from './text'

// One structured model call that works behind a gateway: the shape is stated in the
// prompt as well as sent as a schema (a provider may ignore the schema), the reply is
// parsed defensively and validated in code, and a failed attempt is retried once, without
// the schema when the API refused it. The caller degrades on failure.

export type Structured<T> = { value: T } | { failed: string }

const ATTEMPTS = 2

// `validate` answers the value, or why the reply is unusable.
export async function structuredCall<T>(io: Io, req: CompleteRequest, validate: (json: unknown) => T | string): Promise<Structured<T>> {
  let schema = req.schema
  let failed = ''
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const r = await io.complete({ ...req, schema })
      if (!r.isAnswered) {
        failed = r.reason === 'api-error' ? `API error${r.status ? ' ' + r.status : ''}` : r.reason || 'no answer'
        // A 400 is how the API refuses a schema it cannot use: the next try goes without it.
        if (schema && r.reason === 'api-error' && r.status === 400) schema = undefined
        continue
      }
      const json = parseModelJson(r.text)
      if (json === null) {
        failed = 'unparseable reply'
        continue
      }
      const v = validate(json)
      if (typeof v === 'string') {
        failed = v
        continue
      }
      return { value: v }
    } catch (e) {
      failed = errorMessage(e)
    }
  }
  return { failed }
}

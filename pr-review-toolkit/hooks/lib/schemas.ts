import { LENS_NAMES } from './roster'

// JSON schemas for the structured model calls. Every object closes with
// `additionalProperties: false`, which the API requires of a schema it applies; it refuses
// one with a numeric or string bound (`minimum`, `maxLength`), so ranges are checked in code.

export const SELECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['lenses', 'shape'],
  properties: {
    lenses: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'rationale'],
        properties: { name: { type: 'string', enum: LENS_NAMES }, rationale: { type: 'string' } },
      },
    },
    shape: {
      type: 'object',
      additionalProperties: false,
      required: ['fileCount', 'additions', 'deletions', 'notableAreas'],
      properties: {
        fileCount: { type: 'integer' },
        additions: { type: 'integer' },
        deletions: { type: 'integer' },
        notableAreas: { type: 'array', items: { type: 'string' } },
      },
    },
  },
}

export const GROUPING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['groups', 'keepPositives'],
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['members'],
        properties: {
          members: { type: 'array', items: { type: 'string' } },
          overlap: {
            type: 'object',
            additionalProperties: false,
            required: ['status', 'threadId'],
            properties: { status: { type: 'string', enum: ['overlaps', 'already_covered'] }, threadId: { type: 'string' }, rationale: { type: 'string' } },
          },
          priorId: { type: 'string' },
          title: { type: 'string' },
          claim: { type: 'string' },
        },
      },
    },
    keepPositives: { type: 'array', items: { type: 'integer' } },
  },
}

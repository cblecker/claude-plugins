import { expect, test } from 'claude-code/testing'
import { LENS_NAMES, lensEffort, ROSTER } from '../hooks/lib/roster'

test('the roster names the eight lenses, code-reviewer first', () => {
  expect(LENS_NAMES).toEqual([
    'code-reviewer',
    'silent-failure-hunter',
    'pr-test-analyzer',
    'comment-analyzer',
    'type-design-analyzer',
    'security-reviewer',
    'api-compat-reviewer',
    'concurrency-reviewer',
  ])
  expect(ROSTER.every((l) => l.effort === 'medium')).toBe(true)
  expect(lensEffort('unknown')).toBe('medium')
  expect(ROSTER.filter((l) => l.readsClaudeMd).map((l) => l.name)).toEqual(['code-reviewer'])
})

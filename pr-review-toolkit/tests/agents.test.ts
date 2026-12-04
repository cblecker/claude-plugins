import { expect, test } from 'claude-code/testing'
import { agentSpecs, lensType, REFUTER_TYPE, VERIFIER_TYPE } from '../hooks/lib/agents'

const OPTS = { finderModel: '', refuterModel: '', finderMaxTurns: 60, refuterMaxTurns: 40 }
const models = (opts: typeof OPTS) => Object.fromEntries(agentSpecs({ 'code-reviewer': 'persona' }, opts).map((s) => [s.name, [s.model, s.effort]]))

test('agent types run on their model class unless a model option names one', () => {
  expect(models(OPTS)).toEqual({
    [lensType('code-reviewer')]: ['opus', 'medium'],
    [VERIFIER_TYPE]: ['opus', 'medium'],
    [REFUTER_TYPE]: ['opus', 'high'],
  })
  expect(models({ ...OPTS, finderModel: 'claude-sonnet-5-5', refuterModel: ' sonnet ' })).toEqual({
    [lensType('code-reviewer')]: ['claude-sonnet-5-5', 'medium'],
    [VERIFIER_TYPE]: ['claude-sonnet-5-5', 'medium'],
    [REFUTER_TYPE]: ['sonnet', 'high'],
  })
})

import { expect, test } from 'claude-code/testing'
import { usageOf } from '../hooks/lib/engine'

test("an agent's usage sums its models and names the one that wrote the most", () => {
  const usage = [
    { input_tokens: 10, output_tokens: 900, model: 'opus' },
    { input_tokens: 5, output_tokens: 20, model: 'haiku' },
  ]
  expect(usageOf({ id: 'a', status: 'completed', usage })).toMatchObject({ input: 15, output: 920, model: 'opus' })
})

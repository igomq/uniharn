import test from 'node:test';
import assert from 'node:assert/strict';
import { manualForm, manualPatch, type ManualUsage } from '../src/lib/usage.ts';

const manual = (tokens: ManualUsage['tokens']): ManualUsage => ({ accountLabel: null, plan: null, credit: null, note: null, preferredUseCase: null, usagePercent: null, tokens, resetAt: null });

test('the manual form leaves unset token counts empty and keeps entered zeros', () => {
  const form = manualForm(manual({ input: 1200 }));
  assert.equal(form.input, '1200');
  assert.equal(form.output, '');
  assert.equal(form.cachedRead, '');
  assert.equal(manualForm(manual({ input: 0, output: null })).input, '0');
  assert.equal(manualForm(manual({ input: 0, output: null })).output, '');
});

test('clearing the only manual token count clears the manual token override', () => {
  const form = manualForm(manual({ input: 1200 }));
  form.input = '';
  const result = manualPatch(form);
  assert.ok('patch' in result);
  assert.equal((result.patch as { tokens: unknown }).tokens, null);
});

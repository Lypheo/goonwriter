import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/services/streamedContent.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { createPrefillFilter, splitStreamedContent } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`
);

function receive(chunks, baseResponse = 'Prefill', baseThinking = 'Existing thought', chat = true) {
  const state = { inThink: false, buffer: '' };
  const responseFilter = createPrefillFilter(chat ? baseResponse : '');
  const rawFilter = createPrefillFilter(chat ? baseThinking.trim() : '');
  const explicitFilter = createPrefillFilter(chat ? baseThinking.trim() : '');
  let response = baseResponse;
  let thinking = baseThinking;
  for (const { text = '', reasoning = '' } of chunks) {
    const parsed = splitStreamedContent(text, state, '<think>', '</think>');
    response += responseFilter.push(parsed.responsePart);
    thinking += rawFilter.push(parsed.thinkingPart) + explicitFilter.push(reasoning);
  }
  if (state.inThink) thinking += rawFilter.push(state.buffer);
  else response += responseFilter.push(state.buffer);
  response += responseFilter.finish();
  thinking += rawFilter.finish() + explicitFilter.finish();
  return { response, thinking };
}

test('raw echoed thinking and response are not appended to stored prefills', () => {
  assert.deepEqual(receive([
    { text: '<think>Existing thought</think>Prefill' },
    { text: ' continuation' },
  ]), { response: 'Prefill continuation', thinking: 'Existing thought' });
});

test('explicit reasoning echo precedes a chunked response echo', () => {
  assert.deepEqual(receive([
    { reasoning: 'Existing ' }, { reasoning: 'thought' },
    { text: 'Pre' }, { text: 'fill continuation' },
  ]), { response: 'Prefill continuation', thinking: 'Existing thought' });
});

test('both channels can echo the supplied reasoning independently', () => {
  assert.deepEqual(receive([
    { reasoning: 'Existing thought' },
    { text: '<think>Existing thought</think>Prefill continuation' },
  ]), { response: 'Prefill continuation', thinking: 'Existing thought' });
});

test('every possible split of tags and echoed prefills works', () => {
  const content = '<think>Existing thought</think>Prefill continuation';
  for (let split = 0; split <= content.length; split++) {
    assert.deepEqual(receive([{ text: content.slice(0, split) }, { text: content.slice(split) }]),
      { response: 'Prefill continuation', thinking: 'Existing thought' }, `split ${split}`);
  }
  assert.deepEqual(receive([...content].map(text => ({ text }))),
    { response: 'Prefill continuation', thinking: 'Existing thought' });
});

test('new reasoning after an echo and trimmed prompt thinking are preserved', () => {
  assert.deepEqual(receive([
    { text: '<think>Existing thought new thought</think>Prefill continuation' },
  ], 'Prefill', ' Existing thought '),
  { response: 'Prefill continuation', thinking: ' Existing thought  new thought' });
});

test('normal continuations and legitimate repeated reasoning are preserved', () => {
  assert.deepEqual(receive([
    { reasoning: 'new' }, { reasoning: 'new' }, { text: ' continuation' },
  ]), { response: 'Prefill continuation', thinking: 'Existing thoughtnewnew' });
});

test('incomplete and mismatching prefixes are released at completion', () => {
  assert.equal(receive([{ text: 'Pre' }]).response, 'PrefillPre');
  assert.equal(receive([{ text: 'Pre' }, { text: 'sto' }]).response, 'PrefillPresto');
  assert.equal(receive([{ reasoning: 'Existing' }]).thinking, 'Existing thoughtExisting');
});

test('text completion mode does not suppress prefills', () => {
  assert.deepEqual(receive([
    { text: '<think>Existing thought</think>Prefill' },
  ], 'Prefill', 'Existing thought', false),
  { response: 'PrefillPrefill', thinking: 'Existing thoughtExisting thought' });
});

test('empty response prefill still suppresses the thinking echo', () => {
  assert.deepEqual(receive([{ text: '<think>Existing thought</think>new response' }], ''),
    { response: 'new response', thinking: 'Existing thought' });
});
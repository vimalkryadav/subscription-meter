import test from 'node:test';
import assert from 'node:assert/strict';
import { requestMessages, responseMessage, streamedMessage } from '../src/admin/transcript.ts';

test('reads Claude and OpenAI requests, and refuses to guess at other shapes', () => {
  const claude = requestMessages(JSON.stringify({ system: [{ type: 'text', text: 'Be brief' }], tools: [{ name: 'Read' }], messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { path: 'a' } }] }, { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'file' }] }] }] }));
  assert.deepEqual(claude.tools, ['Read']);
  assert.deepEqual(claude.messages.map((m) => [m.role, m.parts[0].kind]), [['system', 'text'], ['user', 'text'], ['assistant', 'tool'], ['user', 'result']]);
  assert.equal(claude.messages[3].parts[0].text, 'file');
  const openai = requestMessages({ instructions: 'Be brief', input: [{ role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }, { type: 'function_call', name: 'ls', arguments: '{}' }, { type: 'function_call_output', output: 'a' }] });
  assert.deepEqual(openai.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(requestMessages({ input: 'Hello' }).messages[0].role, 'user');
  for (const odd of [null, '', '{"cut', '[1]', '{"model":"x"}']) assert.equal(requestMessages(odd), null);
});
test('rebuilds a streamed answer from events', () => {
  const event = (value) => ({ event_data: JSON.stringify(value) });
  const message = streamedMessage([
    event({ type: 'message_start' }), event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }), event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
    event({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Read', input: {} } }), event({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } }),
    { event_data: 'broken{' },
  ]);
  assert.deepEqual(message.parts, [{ kind: 'text', text: 'Hello' }, { kind: 'tool', title: 'Tool call · Read', text: '{"a":1}' }]);
  assert.equal(streamedMessage([event({ type: 'response.output_text.delta', output_index: 0, delta: 'Hi' })]).parts[0].text, 'Hi');
  assert.equal(streamedMessage([event({ type: 'message_stop' })]), null);
});
test('reads complete answers and errors', () => {
  assert.equal(responseMessage({ content: [{ type: 'text', text: 'Hi' }] }).parts[0].text, 'Hi');
  assert.equal(responseMessage({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] }] }).parts[0].text, 'Hi');
  assert.equal(responseMessage({ type: 'error', error: { message: 'No' } }).parts[0].text, 'No');
  assert.equal(responseMessage('plain'), null);
});

test('direct Responses renders instructions, text and terminal events without repeating deltas', () => {
  const input = requestMessages({ instructions: 'Be brief', input: 'Question' });
  assert.deepEqual(input.messages.map(m => [m.role, m.parts[0].text]), [['system', 'Be brief'], ['user', 'Question']]);
  const response = { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Answer' }] }] };
  const completed = { event_data: JSON.stringify({ type: 'response.completed', response }) };
  const deltas = ['Ans', 'wer'].map(delta => ({ event_data: { type: 'response.output_text.delta', delta } }));
  for (const events of [deltas, [completed], [...deltas, completed]]) assert.deepEqual(streamedMessage(events), responseMessage(response));
});

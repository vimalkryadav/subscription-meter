/** Turns captured request and response JSON into messages a person can read. Unknown shapes return null, never a guess. */
export type PartKind = 'text' | 'thinking' | 'tool' | 'result' | 'other';
export interface Part { kind: PartKind; title?: string; text: string }
export interface Message { role: string; parts: Part[] }
type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const show = (value: unknown) => typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2);

function part(block: unknown): Part {
  if (!object(block)) return { kind: 'text', text: show(block) };
  switch (block.type) {
    case 'text': case 'input_text': case 'output_text': return { kind: 'text', text: show(block.text) };
    case 'thinking': return { kind: 'thinking', title: 'Thinking', text: show(block.thinking) };
    case 'reasoning': return { kind: 'thinking', title: 'Reasoning', text: parts(block.summary).map(p => p.text).join('\n') || 'Not readable: the provider encrypted it.' };
    case 'summary_text': return { kind: 'thinking', text: show(block.text) };
    case 'redacted_thinking': return { kind: 'thinking', title: 'Thinking', text: 'Not readable: the provider encrypted it.' };
    case 'tool_use': case 'server_tool_use': return { kind: 'tool', title: 'Tool call · ' + show(block.name), text: show(block.input) };
    case 'function_call': case 'custom_tool_call': return { kind: 'tool', title: 'Tool call · ' + show(block.name), text: show(block.arguments ?? block.input) };
    case 'tool_result': return { kind: 'result', title: block.is_error ? 'Tool result · error' : 'Tool result', text: parts(block.content).map(p => p.text).join('\n') };
    case 'function_call_output': case 'custom_tool_call_output': return { kind: 'result', title: 'Tool result', text: show(block.output) };
    case 'image': case 'input_image': return { kind: 'other', title: 'Image', text: 'Image content. See the raw view.' };
    default: return { kind: 'other', title: show(block.type) || 'Content', text: show(block) };
  }
}
function parts(content: unknown): Part[] {
  if (content == null) return [];
  return (Array.isArray(content) ? content : [content]).map(part);
}
/** OpenAI lists tool calls beside messages, so an entry without a role belongs to whoever produced it. */
function message(entry: unknown): Message {
  if (object(entry) && (entry.role || entry.type === 'message')) return { role: show(entry.role) || 'assistant', parts: parts(entry.content) };
  const only = part(entry);
  return { role: only.kind === 'result' ? 'tool' : typeof entry === 'string' ? 'user' : 'assistant', parts: [only] };
}
function parse(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}
export function requestMessages(raw: unknown): { messages: Message[]; tools: string[] } | null {
  const body = parse(raw);
  if (!object(body)) return null;
  const list = body.messages ?? body.input;
  if (!Array.isArray(list) && typeof list !== 'string') return null;
  const system = parts(body.system ?? body.instructions);
  const messages = [...(system.length ? [{ role: 'system', parts: system }] : []), ...(Array.isArray(list) ? list : [list]).map(message)];
  const tools = Array.isArray(body.tools) ? body.tools.map(tool => object(tool) ? show(tool.name ?? tool.type) : '').filter(Boolean) : [];
  return { messages, tools };
}
export function responseMessage(raw: unknown): Message | null {
  const body = parse(raw);
  if (!object(body)) return null;
  if (body.type === 'error' || body.error) return { role: 'error', parts: [{ kind: 'other', title: 'Error', text: show(object(body.error) ? body.error.message ?? body.error : body.error) }] };
  if (Array.isArray(body.content)) return { role: 'assistant', parts: parts(body.content) };
  if (typeof body.output_text === 'string') return { role: 'assistant', parts: parts(body.output_text) };
  if (Array.isArray(body.output)) return { role: 'assistant', parts: body.output.flatMap(entry => message(entry).parts) };
  return null;
}
/** Rebuilds a streamed answer from its stored events. */
export function streamedMessage(events: { event_data?: unknown }[]): Message | null {
  const blocks = new Map<string, Part>(), at = (key: unknown, start: Part) => {
    const id = String(key ?? 0), existing = blocks.get(id);
    if (existing) return existing;
    blocks.set(id, start); return start;
  };
  for (const { event_data } of events) {
    const event = parse(event_data);
    if (!object(event)) continue;
    if (event.type === 'response.completed') {
      const completed = responseMessage(event.response);
      if (completed?.parts.some(part => part.kind === 'text' && part.text)) return completed;
    }
    if (event.type === 'error' || event.type === 'response.failed') { const failed = responseMessage(object(event.response) ? event.response : event); if (failed) blocks.set('error', failed.parts[0]); }
    else if (event.type === 'content_block_start' && object(event.content_block)) {
      const block = part(event.content_block);
      // A tool call starts with an empty input object; its real input arrives in the deltas.
      at(event.index, block.kind === 'tool' && block.text === '{}' ? { ...block, text: '' } : block);
    } else if (event.type === 'content_block_delta' && object(event.delta)) {
      const { delta } = event;
      if (delta.type === 'text_delta') at(event.index, { kind: 'text', text: '' }).text += show(delta.text);
      else if (delta.type === 'thinking_delta') at(event.index, { kind: 'thinking', title: 'Thinking', text: '' }).text += show(delta.thinking);
      else if (delta.type === 'input_json_delta') at(event.index, { kind: 'tool', title: 'Tool call', text: '' }).text += show(delta.partial_json);
    } else if (event.type === 'response.output_text.delta') at('o' + show(event.output_index), { kind: 'text', text: '' }).text += show(event.delta);
    else if (event.type === 'response.output_item.done' && object(event.item) && event.item.type !== 'message') blocks.set('o' + show(event.output_index), part(event.item));
  }
  const result = [...blocks.values()].filter(block => block.text || block.kind === 'tool');
  return result.length ? { role: 'assistant', parts: result } : null;
}

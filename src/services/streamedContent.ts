export interface ThinkStreamState {
  inThink: boolean;
  buffer: string;
}

// Keep a possible tag suffix buffered so tags split across deltas remain intact.
function partialTagLength(text: string, tags: string[]): number {
  for (let length = Math.min(text.length, Math.max(...tags.map(tag => tag.length)) - 1); length > 0; length--) {
    if (tags.some(tag => tag.startsWith(text.slice(-length)))) return length;
  }
  return 0;
}

export function splitStreamedContent(
  rawChunk: string,
  state: ThinkStreamState,
  thinkTagPrefix: string,
  thinkTagSuffix: string
): { responsePart: string; thinkingPart: string } {
  if (!thinkTagPrefix || !thinkTagSuffix) return { responsePart: rawChunk, thinkingPart: '' };
  state.buffer += rawChunk;
  let responsePart = '';
  let thinkingPart = '';

  while (state.buffer.length > 0) {
    if (state.inThink) {
      const endIdx = state.buffer.indexOf(thinkTagSuffix);
      if (endIdx === -1) {
        const keep = partialTagLength(state.buffer, [thinkTagSuffix]);
        thinkingPart += state.buffer.slice(0, state.buffer.length - keep);
        state.buffer = state.buffer.slice(state.buffer.length - keep);
        break;
      }
      thinkingPart += state.buffer.slice(0, endIdx);
      state.buffer = state.buffer.slice(endIdx + thinkTagSuffix.length);
      state.inThink = false;
      continue;
    }

    const startIdx = state.buffer.indexOf(thinkTagPrefix);
    const endIdx = state.buffer.indexOf(thinkTagSuffix);
    if (endIdx !== -1 && (startIdx === -1 || endIdx < startIdx)) {
      // Preserve the existing handling of reasoning with only a closing tag.
      thinkingPart += state.buffer.slice(0, endIdx);
      state.buffer = state.buffer.slice(endIdx + thinkTagSuffix.length);
      continue;
    }
    if (startIdx === -1) {
      const keep = partialTagLength(state.buffer, [thinkTagPrefix, thinkTagSuffix]);
      responsePart += state.buffer.slice(0, state.buffer.length - keep);
      state.buffer = state.buffer.slice(state.buffer.length - keep);
      break;
    }
    responsePart += state.buffer.slice(0, startIdx);
    state.buffer = state.buffer.slice(startIdx + thinkTagPrefix.length);
    state.inThink = true;
  }
  return { responsePart, thinkingPart };
}

// Only suppress a complete echo at the start, never repeated text later on.
export function createPrefillFilter(prefill: string) {
  let pending = '';
  let checking = prefill.length > 0;
  return {
    push(text: string): string {
      if (!checking || !text) return text;
      pending += text;
      if (pending.startsWith(prefill)) {
        checking = false;
        const result = pending.slice(prefill.length);
        pending = '';
        return result;
      }
      if (prefill.startsWith(pending)) return '';
      checking = false;
      const result = pending;
      pending = '';
      return result;
    },
    finish(): string {
      checking = false;
      const result = pending;
      pending = '';
      return result;
    },
  };
}
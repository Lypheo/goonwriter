import type { JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { AuthorshipSpan } from '../types';

export const AUTHORSHIP_MARK_NAME = 'authorship';
export const AUTHORSHIP_PRESERVE_META = 'authorship:preserve';
export const AUTHORSHIP_COLOR_COUNT = 10;

export function getModelColorIndex(modelId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < modelId.length; i += 1) {
    hash ^= modelId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % AUTHORSHIP_COLOR_COUNT;
}

export function normalizeAuthorshipSpans(
  spans: AuthorshipSpan[] | undefined,
  contentLength: number,
  content?: string
): AuthorshipSpan[] {
  if (!spans || spans.length === 0 || contentLength <= 0) {
    return [];
  }

  const valid: AuthorshipSpan[] = [];
  for (const span of spans) {
    if (!span || typeof span.modelId !== 'string' || !span.modelId) continue;
    const start = Math.max(0, Math.min(contentLength, Math.floor(span.start)));
    const end = Math.max(0, Math.min(contentLength, Math.floor(span.end)));
    if (end <= start) continue;
    valid.push({ start, end, modelId: span.modelId });
  }

  if (valid.length === 0) return [];

  valid.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: AuthorshipSpan[] = [];
  for (const span of valid) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...span });
      continue;
    }

    if (span.start < prev.end) {
      // Overlap: trim previous span to keep non-overlapping invariant.
      if (prev.modelId === span.modelId) {
        prev.end = Math.max(prev.end, span.end);
      } else {
        prev.end = span.start;
        if (prev.end <= prev.start) {
          merged.pop();
        }
        merged.push({ ...span });
      }
      continue;
    }

    const canMergeSameModel =
      prev.modelId === span.modelId &&
      (span.start === prev.end ||
        (content !== undefined && /^\n+$/.test(content.slice(prev.end, span.start))));

    if (canMergeSameModel) {
      prev.end = span.end;
    } else {
      merged.push({ ...span });
    }
  }

  return merged;
}

export function areAuthorshipSpansEqual(
  a: AuthorshipSpan[] | undefined,
  b: AuthorshipSpan[] | undefined
): boolean {
  const left = a || [];
  const right = b || [];
  if (left.length !== right.length) return false;

  for (let i = 0; i < left.length; i += 1) {
    if (
      left[i].start !== right[i].start ||
      left[i].end !== right[i].end ||
      left[i].modelId !== right[i].modelId
    ) {
      return false;
    }
  }

  return true;
}

export function appendAuthorshipSpan(
  baseSpans: AuthorshipSpan[] | undefined,
  start: number,
  end: number,
  modelId: string,
  fullContent?: string
): AuthorshipSpan[] {
  const clippedBase = normalizeAuthorshipSpans(baseSpans, start, fullContent);
  if (!modelId || end <= start) {
    return clippedBase;
  }

  return normalizeAuthorshipSpans(
    [...clippedBase, { start, end, modelId }],
    end,
    fullContent
  );
}

export function clipAuthorshipSpans(
  spans: AuthorshipSpan[] | undefined,
  from: number,
  to: number,
  sliceContent?: string
): AuthorshipSpan[] {
  if (!spans || spans.length === 0 || to <= from) return [];

  const clipped: AuthorshipSpan[] = [];
  for (const span of spans) {
    const start = Math.max(from, span.start);
    const end = Math.min(to, span.end);
    if (end > start) {
      clipped.push({
        start: start - from,
        end: end - from,
        modelId: span.modelId,
      });
    }
  }

  return normalizeAuthorshipSpans(clipped, to - from, sliceContent);
}

function buildParagraphInlineNodes(
  paragraphText: string,
  paragraphStartOffset: number,
  spans: AuthorshipSpan[]
): JSONContent[] {
  if (!paragraphText) return [];

  const paragraphEndOffset = paragraphStartOffset + paragraphText.length;

  // Collect relevant spans overlapping this paragraph.
  const overlapping = spans.filter(
    (span) => span.end > paragraphStartOffset && span.start < paragraphEndOffset
  );

  // Build segments split on both hard breaks ('\n') and span boundaries.
  const boundaries = new Set<number>([0, paragraphText.length]);
  for (let i = 0; i < paragraphText.length; i += 1) {
    if (paragraphText[i] === '\n') {
      boundaries.add(i);
      boundaries.add(i + 1);
    }
  }
  for (const span of overlapping) {
    boundaries.add(Math.max(0, span.start - paragraphStartOffset));
    boundaries.add(Math.min(paragraphText.length, span.end - paragraphStartOffset));
  }

  const sortedPoints = Array.from(boundaries).sort((a, b) => a - b);
  const nodes: JSONContent[] = [];

  for (let i = 0; i < sortedPoints.length - 1; i += 1) {
    const segStart = sortedPoints[i];
    const segEnd = sortedPoints[i + 1];
    if (segEnd <= segStart) continue;

    const absStart = paragraphStartOffset + segStart;
    const hitSpan = overlapping.find((span) => span.start <= absStart && span.end >= absStart + (segEnd - segStart));
    const marks = hitSpan
      ? [{ type: AUTHORSHIP_MARK_NAME, attrs: { modelId: hitSpan.modelId } }]
      : undefined;

    const slice = paragraphText.slice(segStart, segEnd);
    if (slice === '\n') {
      nodes.push(marks ? { type: 'hardBreak', marks } : { type: 'hardBreak' });
    } else {
      nodes.push(marks ? { type: 'text', text: slice, marks } : { type: 'text', text: slice });
    }
  }

  return nodes;
}

export function buildSectionDoc(
  content: string,
  authorship?: AuthorshipSpan[]
): JSONContent {
  if (!content) {
    return {
      type: 'doc',
      content: [{ type: 'paragraph' }],
    };
  }

  const normalizedSpans = normalizeAuthorshipSpans(authorship, content.length, content);
  const paragraphs = content.split('\n\n');
  const paragraphNodes: JSONContent[] = [];
  let offset = 0;

  for (let i = 0; i < paragraphs.length; i += 1) {
    const paragraphText = paragraphs[i];
    const inlineNodes = buildParagraphInlineNodes(paragraphText, offset, normalizedSpans);
    paragraphNodes.push(
      inlineNodes.length > 0
        ? { type: 'paragraph', content: inlineNodes }
        : { type: 'paragraph' }
    );
    offset += paragraphText.length + 2; // +2 for '\n\n'
  }

  return {
    type: 'doc',
    content: paragraphNodes,
  };
}

export function buildMarkedInsertionContent(text: string, modelId: string): JSONContent[] {
  const marks = [{ type: AUTHORSHIP_MARK_NAME, attrs: { modelId } }];
  const lines = text.split('\n');
  const nodes: JSONContent[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      nodes.push({ type: 'hardBreak', marks });
    }
    if (lines[i].length > 0) {
      nodes.push({ type: 'text', text: lines[i], marks });
    }
  }

  return nodes;
}

export function extractContentAndAuthorship(doc: ProseMirrorNode): {
  content: string;
  authorship: AuthorshipSpan[];
} {
  let content = '';
  const rawSpans: AuthorshipSpan[] = [];

  doc.nodesBetween(0, doc.content.size, (node, pos) => {
    if (node.isBlock && pos > 0) {
      content += '\n\n';
    }

    if (node.type.name === 'hardBreak') {
      const start = content.length;
      content += '\n';
      const mark = node.marks.find((item) => item.type.name === AUTHORSHIP_MARK_NAME);
      const modelId = mark?.attrs?.modelId;
      if (typeof modelId === 'string' && modelId) {
        rawSpans.push({ start, end: content.length, modelId });
      }
      return false;
    }

    if (node.isText && node.text) {
      const start = content.length;
      content += node.text;
      const mark = node.marks.find((item) => item.type.name === AUTHORSHIP_MARK_NAME);
      const modelId = mark?.attrs?.modelId;
      if (typeof modelId === 'string' && modelId) {
        rawSpans.push({ start, end: content.length, modelId });
      }
    }
  });

  return {
    content,
    authorship: normalizeAuthorshipSpans(rawSpans, content.length, content),
  };
}

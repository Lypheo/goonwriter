import { Extension, Mark, mergeAttributes } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import {
  AUTHORSHIP_MARK_NAME,
  AUTHORSHIP_PRESERVE_META,
  getModelColorIndex,
} from '../../services/authorship';

function findMarkdownFormattingWithPositions(
  doc: import('@tiptap/pm/model').Node
): { from: number; to: number; type: string }[] {
  const decorations: { from: number; to: number; type: string }[] = [];

  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return true;

    const text = node.text;
    const basePos = pos;

    const headerMatch = text.match(/^(#{1,6})\s/);
    if (headerMatch) {
      decorations.push({
        from: basePos,
        to: basePos + headerMatch[1].length,
        type: `header-marker-${headerMatch[1].length}`,
      });
      decorations.push({
        from: basePos,
        to: basePos + text.length,
        type: `header-${headerMatch[1].length}`,
      });
    }

    const boldRegex = /(\*\*)(.+?)\1/g;
    let match;
    while ((match = boldRegex.exec(text)) !== null) {
      decorations.push({
        from: basePos + match.index,
        to: basePos + match.index + 2,
        type: 'bold-marker',
      });
      decorations.push({
        from: basePos + match.index + 2,
        to: basePos + match.index + match[0].length - 2,
        type: 'bold',
      });
      decorations.push({
        from: basePos + match.index + match[0].length - 2,
        to: basePos + match.index + match[0].length,
        type: 'bold-marker',
      });
    }

    const italicRegex = /(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g;
    while ((match = italicRegex.exec(text)) !== null) {
      decorations.push({
        from: basePos + match.index,
        to: basePos + match.index + 1,
        type: 'italic-marker',
      });
      decorations.push({
        from: basePos + match.index + 1,
        to: basePos + match.index + match[0].length - 1,
        type: 'italic',
      });
      decorations.push({
        from: basePos + match.index + match[0].length - 1,
        to: basePos + match.index + match[0].length,
        type: 'italic-marker',
      });
    }

    return true;
  });

  return decorations;
}

const decorationPluginKey = new PluginKey('storyDecorations');

export const StoryDecorations = Extension.create({
  name: 'storyDecorations',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: decorationPluginKey,
        props: {
          decorations(state) {
            const { doc } = state;
            const decorations: Decoration[] = [];

            const formatting = findMarkdownFormattingWithPositions(doc);
            for (const fmt of formatting) {
              decorations.push(
                Decoration.inline(fmt.from, fmt.to, {
                  class: `md-${fmt.type}`,
                })
              );
            }

            return DecorationSet.create(doc, decorations);
          },
        },
      }),
    ];
  },
});

const authorshipHumanEditPluginKey = new PluginKey('authorshipHumanEdit');

export const AuthorshipMark = Mark.create({
  name: AUTHORSHIP_MARK_NAME,
  inclusive: false,
  excludes: AUTHORSHIP_MARK_NAME,

  addAttributes() {
    return {
      modelId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-authorship-model'),
        renderHTML: (attributes) => {
          if (!attributes.modelId) return {};
          const modelId = String(attributes.modelId);
          return {
            'data-authorship-model': modelId,
            'data-authorship-color': String(getModelColorIndex(modelId)),
          };
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-authorship-model]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes({ class: 'authorship-span' }, HTMLAttributes), 0];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: authorshipHumanEditPluginKey,
        appendTransaction(transactions, _oldState, newState) {
          const markType = newState.schema.marks[AUTHORSHIP_MARK_NAME];
          if (!markType) return null;

          let outTr: import('@tiptap/pm/state').Transaction | null = null;
          const docSize = newState.doc.content.size;

          for (let trIndex = 0; trIndex < transactions.length; trIndex += 1) {
            const tr = transactions[trIndex];
            if (!tr.docChanged) continue;
            if (tr.getMeta(AUTHORSHIP_PRESERVE_META)) continue;
            if (isHistoryTransaction(tr)) continue;
            if (tr.getMeta('paste') || tr.getMeta('uiEvent') === 'paste' || tr.getMeta('uiEvent') === 'drop') {
              continue;
            }

            for (let stepIndex = 0; stepIndex < tr.steps.length; stepIndex += 1) {
              const step = tr.steps[stepIndex];
              if (!(step instanceof ReplaceStep) || step.slice.size === 0) continue;

              let mappedFrom = tr.mapping.slice(stepIndex + 1).map(step.from, -1);
              let mappedTo = tr.mapping.slice(stepIndex + 1).map(step.from + step.slice.size, 1);

              for (let nextIndex = trIndex + 1; nextIndex < transactions.length; nextIndex += 1) {
                mappedFrom = transactions[nextIndex].mapping.map(mappedFrom, -1);
                mappedTo = transactions[nextIndex].mapping.map(mappedTo, 1);
              }

              mappedFrom = Math.max(0, Math.min(docSize, mappedFrom));
              mappedTo = Math.max(0, Math.min(docSize, mappedTo));

              if (mappedTo > mappedFrom && newState.doc.rangeHasMark(mappedFrom, mappedTo, markType)) {
                outTr = outTr || newState.tr;
                outTr.removeMark(mappedFrom, mappedTo, markType);
              }
            }
          }

          if (outTr && newState.storedMarks?.some((mark) => mark.type === markType)) {
            outTr.setStoredMarks(newState.storedMarks.filter((mark) => mark.type !== markType));
          }

          return outTr;
        },
      }),
    ];
  },
});

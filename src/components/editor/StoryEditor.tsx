import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import HardBreak from '@tiptap/extension-hard-break';
import Placeholder from '@tiptap/extension-placeholder';
import { UndoRedo } from '@tiptap/extensions';
import type { Editor } from '@tiptap/core';
import { useAppStore, useCompletionModelStore, useDataStore, useGenerationStore, useModelStore, useProviderStore } from '../../stores';
import type { AuthorshipSpan, ResolvedCompletionModelConfig, StorySection } from '../../types';
import { streamSentenceCompletion } from '../../services/llmService';
import { startStoryGeneration, stopStoryGeneration } from '../../services/generationController';
import { createId } from '../../services/id';
import {
  AUTHORSHIP_MARK_NAME,
  AUTHORSHIP_PRESERVE_META,
  areAuthorshipSpansEqual,
  buildMarkedInsertionContent,
  buildSectionDoc,
  clipAuthorshipSpans,
  extractContentAndAuthorship,
  getModelColorIndex,
  normalizeAuthorshipSpans,
} from '../../services/authorship';
import { CompletionPopup, type CompletionItem } from './CompletionPopup';
import { AuthorshipMark, StoryDecorations } from './extensions';

const SHOW_AUTHORSHIP_STORAGE_KEY = 'goonwriter:showAuthorshipHighlights';

function readStoredShowAuthorship(): boolean {
  if (typeof window === 'undefined') return false;
  return window.localStorage.getItem(SHOW_AUTHORSHIP_STORAGE_KEY) === 'true';
}

function createSection(type: StorySection['type'], content = ''): StorySection {
  return {
    id: createId(),
    type,
    content,
    collapsed: false,
  };
}

function getFirstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0] || '';
  return line.length > 0 ? line : ' ';
}

function isCollapsibleSection(content: string): boolean {
  return /\r?\n/.test(content);
}

function SectionInlineEditor({
  sectionId,
  section,
  isGenerating,
  trackAuthorship = false,
  onChange,
  onFocus,
  onBlur,
  focusIndex,
  onEditorReady,
  onKeyDown,
}: {
  sectionId: string;
  section: StorySection;
  isGenerating: boolean;
  trackAuthorship?: boolean;
  onChange: (content: string, authorship?: AuthorshipSpan[]) => void;
  onFocus: () => void;
  onBlur?: (event: FocusEvent | null) => void;
  focusIndex?: number | null;
  onEditorReady: (sectionId: string, editor: Editor | null) => void;
  onKeyDown?: (editor: Editor, event: KeyboardEvent) => boolean;
}) {
  const editor = useEditor({
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      UndoRedo,
      Placeholder.configure({
        placeholder: section.type === 'assistant' ? 'Assistant response appears here…' : `Write ${section.type} content…`,
      }),
      StoryDecorations,
      ...(trackAuthorship ? [AuthorshipMark] : []),
    ],
    content: buildSectionDoc(section.content, trackAuthorship ? section.authorship : undefined),
    editable: !isGenerating,
    onFocus,
    onBlur: ({ event }) => {
      onBlur?.(event as FocusEvent);
    },
    onUpdate: ({ editor }) => {
      if (trackAuthorship) {
        const extracted = extractContentAndAuthorship(editor.state.doc);
        onChange(extracted.content, extracted.authorship);
      } else {
        onChange(editor.getText({ blockSeparator: '\n\n' }));
      }
    },
    editorProps: {
      handleKeyDown: (_view, event) => {
        if (editor && onKeyDown) {
          const handled = onKeyDown(editor, event as KeyboardEvent);
          if (handled) {
            event.preventDefault();
            event.stopPropagation();
            (event as KeyboardEvent).stopImmediatePropagation?.();
            return true;
          }
        }
        return false;
      },
    },
  });

  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!isGenerating);
  }, [editor, isGenerating]);

  useEffect(() => {
    if (!editor) return;
    if (trackAuthorship) {
      const current = extractContentAndAuthorship(editor.state.doc);
      const incomingAuthorship = normalizeAuthorshipSpans(
        section.authorship,
        section.content.length,
        section.content
      );
      if (
        current.content !== section.content ||
        !areAuthorshipSpansEqual(current.authorship, incomingAuthorship)
      ) {
        editor
          .chain()
          .setMeta(AUTHORSHIP_PRESERVE_META, true)
          .setContent(buildSectionDoc(section.content, incomingAuthorship), { emitUpdate: false })
          .run();
      }
      return;
    }

    const current = editor.getText({ blockSeparator: '\n\n' });
    if (current !== section.content) {
      editor.commands.setContent(buildSectionDoc(section.content), { emitUpdate: false });
    }
  }, [editor, section.authorship, section.content, trackAuthorship]);

  useEffect(() => {
    if (!editor || focusIndex == null) return;
    const maxPos = editor.state.doc.content.size;
    const pos = Math.max(1, Math.min(maxPos, focusIndex + 1));
    editor.chain().focus().setTextSelection(pos).run();
  }, [editor, focusIndex]);

  useEffect(() => {
    onEditorReady(sectionId, editor ?? null);
    return () => {
      onEditorReady(sectionId, null);
    };
  }, [editor, onEditorReady, sectionId]);

  useEffect(() => {
    if (!editor || !onKeyDown) return;

    const editorDom = editor.view.dom;
    const handleCapture = (event: KeyboardEvent) => {
      const handled = onKeyDown(editor, event);
      if (!handled) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    editorDom.addEventListener('keydown', handleCapture, true);
    return () => {
      editorDom.removeEventListener('keydown', handleCapture, true);
    };
  }, [editor, onKeyDown]);

  return (
    <EditorContent
      editor={editor}
      className="section-inline-editor"
    />
  );
}

function SectionCollapsedPreview({ section }: { section: StorySection }) {
  const firstLine = getFirstLine(section.content);
  const trackAuthorship = section.type === 'assistant';
  const firstLineAuthorship = useMemo(
    () => (trackAuthorship ? clipAuthorshipSpans(section.authorship, 0, firstLine.length, firstLine) : []),
    [firstLine, section.authorship, trackAuthorship]
  );

  const editor = useEditor({
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      StoryDecorations,
      ...(trackAuthorship ? [AuthorshipMark] : []),
    ],
    content: buildSectionDoc(firstLine, trackAuthorship ? firstLineAuthorship : undefined),
    editable: false,
  });

  useEffect(() => {
    if (!editor) return;
    if (trackAuthorship) {
      const current = extractContentAndAuthorship(editor.state.doc);
      if (
        current.content !== firstLine ||
        !areAuthorshipSpansEqual(current.authorship, firstLineAuthorship)
      ) {
        editor
          .chain()
          .setMeta(AUTHORSHIP_PRESERVE_META, true)
          .setContent(buildSectionDoc(firstLine, firstLineAuthorship), { emitUpdate: false })
          .run();
      }
      return;
    }

    const current = editor.getText({ blockSeparator: '\n\n' });
    if (current !== firstLine) {
      editor.commands.setContent(buildSectionDoc(firstLine), { emitUpdate: false });
    }
  }, [editor, firstLine, firstLineAuthorship, trackAuthorship]);

  return (
    <EditorContent
      editor={editor}
      className="section-inline-editor section-collapsed-markdown"
    />
  );
}

const roleStyles: Record<StorySection['type'], string> = {
  system: 'border-amber-200 bg-amber-50',
  user: 'border-blue-200 bg-blue-50',
  assistant: 'border-emerald-200 bg-emerald-50',
};

interface StoryEditorProps {
  isLeftCollapsed?: boolean;
  onExpandLeft?: () => void;
  isRightCollapsed?: boolean;
  onExpandRight?: () => void;
}

export function StoryEditor({
  isLeftCollapsed = false,
  onExpandLeft,
  isRightCollapsed = false,
  onExpandRight,
}: StoryEditorProps = {}) {
  const { stories, updateStory } = useDataStore();
  const { selectedStoryId, setSelectedStory, userCommandTemplate, setUserCommandTemplate } = useAppStore();
  const { isGenerating, generationUndo, generationUndoReady, consumeGenerationUndo } = useGenerationStore();

  const selectedStory = stories.find((s) => s.id === selectedStoryId);

  const [showTemplateEditor, setShowTemplateEditor] = useState(false);
  const [templateDraft, setTemplateDraft] = useState('');
  const [showAuthorshipHighlights, setShowAuthorshipHighlights] = useState(() => readStoredShowAuthorship());
  const [hoveredAuthorship, setHoveredAuthorship] = useState<{ modelId: string; x: number; y: number } | null>(null);
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null);
  const [scrollNavSectionId, setScrollNavSectionId] = useState<string | null>(null);
  const [pendingCaret, setPendingCaret] = useState<{ sectionId: string; index: number } | null>(null);
  const [pendingRemoveSectionId, setPendingRemoveSectionId] = useState<string | null>(null);
  const [expandedThinkSectionIds, setExpandedThinkSectionIds] = useState<Set<string>>(new Set());
  const [historyTick, setHistoryTick] = useState(0);
  const [completionItems, setCompletionItems] = useState<CompletionItem[]>([]);
  const [completionVisible, setCompletionVisible] = useState(false);
  const [completionSelectedIndex, setCompletionSelectedIndex] = useState(0);
  const [completionPosition, setCompletionPosition] = useState({ top: 0, left: 0 });
  const [scrollMetrics, setScrollMetrics] = useState({ scrollHeight: 1, clientHeight: 1 });
  const [isScrollbarDragging, setIsScrollbarDragging] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollbarThumbRef = useRef<HTMLDivElement | null>(null);
  const scrollTopRef = useRef(0);
  const scrollPositionByStoryRef = useRef<Map<string, number>>(new Map());
  const pendingScrollRestoreRef = useRef<{ storyId: string; desiredTop: number; attempts: number } | null>(null);
  const previousSelectedStoryIdRef = useRef<string | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const sectionEditorsRef = useRef<Map<string, Editor>>(new Map());
  const sectionsRef = useRef<StorySection[]>([]);
  const pendingSectionUpdatesRef = useRef<Map<string, Partial<StorySection>>>(new Map());
  const pendingSectionFlushTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completionAbortControllers = useRef<Map<string, AbortController>>(new Map());
  const completionActiveRef = useRef(false);
  const completionItemsRef = useRef<CompletionItem[]>([]);
  const completionSelectedIndexRef = useRef(0);
  const completionEditorRef = useRef<Editor | null>(null);

  const models = useModelStore((s) => s.models);
  const selectedModelId = useModelStore((s) => s.selectedModelId);
  const apiProviders = useProviderStore((s) => s.providers);
  const completionModels = useCompletionModelStore((s) => s.models);
  const getEnabledCompletionModels = useCompletionModelStore((s) => s.getEnabledModels);
  const accumulateCompletionCost = useCompletionModelStore((s) => s.accumulateCost);

  const selectedModel = useMemo(() => {
    const config = models.find((model) => model.id === selectedModelId) || null;
    if (!config || config.enabled === false) return null;
    const provider = apiProviders.find((item) => item.id === config.providerId);
    return {
      ...config,
      baseUrl: provider?.baseUrl || '',
      token: provider?.token || '',
    };
  }, [apiProviders, models, selectedModelId]);

  const resolveModelName = useCallback((modelId: string) => {
    const mainModel = models.find((m) => m.modelId === modelId || m.id === modelId);
    if (mainModel) return mainModel.name;
    const completionModel = completionModels.find((m) => m.modelId === modelId || m.id === modelId);
    if (completionModel) return completionModel.name;
    return modelId;
  }, [completionModels, models]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(SHOW_AUTHORSHIP_STORAGE_KEY, String(showAuthorshipHighlights));
  }, [showAuthorshipHighlights]);

  const sections = useMemo(() => selectedStory?.sections || [], [selectedStory?.sections]);

  useEffect(() => {
    sectionsRef.current = sections;
  }, [sections]);

  const commitSections = useCallback((nextSections: StorySection[]) => {
    if (!selectedStory) return;
    sectionsRef.current = nextSections;
    updateStory(selectedStory.id, {
      sections: nextSections,
    });
  }, [selectedStory, updateStory]);

  const clearPendingSectionUpdates = useCallback(() => {
    if (pendingSectionFlushTimeoutRef.current) {
      clearTimeout(pendingSectionFlushTimeoutRef.current);
      pendingSectionFlushTimeoutRef.current = null;
    }
    pendingSectionUpdatesRef.current.clear();
  }, []);

  const flushPendingSectionUpdates = useCallback(() => {
    if (pendingSectionFlushTimeoutRef.current) {
      clearTimeout(pendingSectionFlushTimeoutRef.current);
      pendingSectionFlushTimeoutRef.current = null;
    }

    if (!selectedStory) {
      pendingSectionUpdatesRef.current.clear();
      return;
    }

    const pendingById = pendingSectionUpdatesRef.current;
    if (pendingById.size === 0) return;

    let hasChanges = false;
    const nextSections = sectionsRef.current.map((section) => {
      const updates = pendingById.get(section.id);
      if (!updates) return section;

      const nextSection: StorySection = { ...section, ...updates };
      const unchanged =
        nextSection.content === section.content &&
        nextSection.thinkingContent === section.thinkingContent &&
        nextSection.collapsed === section.collapsed &&
        areAuthorshipSpansEqual(nextSection.authorship, section.authorship);

      if (unchanged) {
        return section;
      }

      hasChanges = true;
      return nextSection;
    });

    pendingById.clear();

    if (hasChanges) {
      commitSections(nextSections);
    }
  }, [commitSections, selectedStory]);

  const scheduleSectionTextUpdate = useCallback((sectionId: string, updates: Partial<StorySection>) => {
    const currentSection = sectionsRef.current.find((section) => section.id === sectionId);
    if (!currentSection) return;

    const existing = pendingSectionUpdatesRef.current.get(sectionId) || {};
    const merged = { ...existing, ...updates };

    const nextContent = merged.content ?? currentSection.content;
    const nextThinkingContent = merged.thinkingContent ?? currentSection.thinkingContent;
    const nextCollapsed = merged.collapsed ?? currentSection.collapsed;
    const nextAuthorship = 'authorship' in merged ? merged.authorship : currentSection.authorship;
    const unchanged =
      nextContent === currentSection.content &&
      nextThinkingContent === currentSection.thinkingContent &&
      nextCollapsed === currentSection.collapsed &&
      areAuthorshipSpansEqual(nextAuthorship, currentSection.authorship);

    if (unchanged) {
      pendingSectionUpdatesRef.current.delete(sectionId);
    } else {
      pendingSectionUpdatesRef.current.set(sectionId, merged);
    }

    if (pendingSectionFlushTimeoutRef.current) {
      clearTimeout(pendingSectionFlushTimeoutRef.current);
    }

    pendingSectionFlushTimeoutRef.current = setTimeout(() => {
      flushPendingSectionUpdates();
    }, 120);
  }, [flushPendingSectionUpdates]);


  const updateSection = (sectionId: string, updates: Partial<StorySection>) => {
    if (!selectedStory) return;
    pendingSectionUpdatesRef.current.delete(sectionId);

    const currentSection = sections.find((section) => section.id === sectionId);
    if (!currentSection) return;

    const noOp = Object.entries(updates).every(([key, value]) => {
      const currentValue = currentSection[key as keyof StorySection];
      return currentValue === value;
    });
    if (noOp) return;

    const nextSections = sections.map((section) =>
      section.id === sectionId ? { ...section, ...updates } : section
    );
    commitSections(nextSections);
  };

  const canRemoveSection = (section: StorySection) => {
    if (section.type === 'system') return false;

    if (section.type === 'user') {
      const userCount = sections.filter((s) => s.type === 'user').length;
      return userCount > 1;
    }

    if (section.type === 'assistant') {
      const assistantCount = sections.filter((s) => s.type === 'assistant').length;
      return assistantCount > 1;
    }

    return false;
  };


  const canDeleteFollowingSections = (sectionId: string) => {
    const index = sections.findIndex((section) => section.id === sectionId);
    return index >= 0 && index < sections.length - 1;
  };

  const removeSection = (sectionId: string) => {
    if (!selectedStory) return;

    const target = sections.find((section) => section.id === sectionId);
    if (!target || !canRemoveSection(target)) return;

    const nextSections = sections.filter((section) => section.id !== sectionId);
    commitSections(nextSections);

    if (activeSectionId === sectionId || activeSectionId === `${sectionId}:think`) {
      setActiveSectionId(null);
    }
    if (pendingCaret?.sectionId === sectionId) {
      setPendingCaret(null);
    }
    if (pendingRemoveSectionId === sectionId) {
      setPendingRemoveSectionId(null);
    }
    if (expandedThinkSectionIds.has(sectionId)) {
      setExpandedThinkSectionIds((prev) => {
        const next = new Set(prev);
        next.delete(sectionId);
        return next;
      });
    }
  };

  const deleteFollowingSections = (sectionId: string) => {
    if (!selectedStory) return;

    const index = sections.findIndex((section) => section.id === sectionId);
    if (index < 0 || index >= sections.length - 1) return;

    const nextSections = sections.slice(0, index + 1);
    const keptSectionIds = new Set(nextSections.map((section) => section.id));

    commitSections(nextSections);

    if (
      activeSectionId
      && !keptSectionIds.has(activeSectionId)
      && !keptSectionIds.has(activeSectionId.replace(':think', ''))
    ) {
      setActiveSectionId(sectionId);
    }

    if (pendingCaret && !keptSectionIds.has(pendingCaret.sectionId)) {
      setPendingCaret(null);
    }

    if (pendingRemoveSectionId && !keptSectionIds.has(pendingRemoveSectionId)) {
      setPendingRemoveSectionId(null);
    }

    setExpandedThinkSectionIds((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (keptSectionIds.has(id)) next.add(id);
      }
      return next;
    });
  };


  const toggleThinkCollapsed = (sectionId: string) => {
    setExpandedThinkSectionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  };

  const findInsertAnchorIndex = (afterSectionId?: string): number => {
    if (sections.length === 0) return -1;

    const requestedIndex = afterSectionId ? sections.findIndex((section) => section.id === afterSectionId) : -1;
    const startIndex = requestedIndex >= 0 ? requestedIndex : sections.length - 1;

    for (let index = startIndex; index >= 0; index -= 1) {
      if (sections[index].type === 'assistant') return index;
    }

    return sections.length - 1;
  };

  const insertUserTurn = useCallback((defaultText = '', afterSectionId?: string) => {
    if (!selectedStory) return;

    const anchorKey = afterSectionId || activeSectionId || undefined;
    const normalizedAnchor = anchorKey?.endsWith(':think') ? anchorKey.slice(0, -':think'.length) : anchorKey;
    const anchorIndex = findInsertAnchorIndex(normalizedAnchor);
    const userSection = createSection('user', defaultText);
    const assistantSection = createSection('assistant', '');

    const nextSections = [...sections];
    nextSections.splice(anchorIndex + 1, 0, userSection, assistantSection);
    commitSections(nextSections);

    setActiveSectionId(userSection.id);
    return { userSectionId: userSection.id, assistantSectionId: assistantSection.id };
  }, [activeSectionId, commitSections, findInsertAnchorIndex, sections, selectedStory]);

  const resolveTemplate = useCallback(() => {
    const cursorMarker = '{cursor}';
    let resolved = userCommandTemplate || cursorMarker;
    resolved = resolved.replace(/\\n/g, '\n');

    const cursorIndex = resolved.indexOf(cursorMarker);
    const text = resolved.replace(cursorMarker, '');

    return { text, cursorIndex: cursorIndex >= 0 ? cursorIndex : text.length };
  }, [userCommandTemplate]);

  const handleCreateUserTurn = useCallback(() => {
    const resolved = resolveTemplate();
    const inserted = insertUserTurn(resolved.text);
    if (!inserted) return;

    setPendingCaret({ sectionId: inserted.userSectionId, index: resolved.cursorIndex });
    requestAnimationFrame(() => {
      const sectionElement = document.querySelector(`[data-section-id="${inserted.userSectionId}"]`);
      sectionElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }, [insertUserTurn, resolveTemplate]);

  useEffect(() => {
    if (!pendingCaret) return;
    const sectionStillExists = sections.some((section) => section.id === pendingCaret.sectionId);
    if (!sectionStillExists) {
      setPendingCaret(null);
    }
  }, [pendingCaret, sections]);

  useEffect(() => {
    if (!pendingRemoveSectionId) return;
    const stillExists = sections.some((section) => section.id === pendingRemoveSectionId);
    if (!stillExists) {
      setPendingRemoveSectionId(null);
    }
  }, [pendingRemoveSectionId, sections]);

  const handleEditorReady = useCallback((sectionId: string, editor: Editor | null) => {
    const current = sectionEditorsRef.current.get(sectionId) ?? null;
    if (current === editor) return;

    if (editor) {
      sectionEditorsRef.current.set(sectionId, editor);
    } else {
      sectionEditorsRef.current.delete(sectionId);
    }
    setHistoryTick((t) => t + 1);
  }, []);

  const activeEditor = useMemo(() => {
    if (activeSectionId) {
      const byActive = sectionEditorsRef.current.get(activeSectionId);
      if (byActive) return byActive;
    }
    for (const section of sections) {
      const editor = sectionEditorsRef.current.get(section.id);
      if (editor) return editor;
    }
    return null;
  }, [activeSectionId, sections, historyTick]);

  const hasGenerationUndo = Boolean(
    selectedStory &&
    generationUndo &&
    generationUndoReady &&
    generationUndo.storyId === selectedStory.id
  );
  const canUndo = hasGenerationUndo || !!activeEditor?.can().undo();
  const canRedo = !!activeEditor?.can().redo();
  const canRegenerate = Boolean(selectedStory && selectedModel && (isGenerating || canUndo));

  const normalizedActiveSectionId = activeSectionId?.endsWith(':think')
    ? activeSectionId.slice(0, -':think'.length)
    : activeSectionId;

  const navigationAnchorSectionId = scrollNavSectionId && sections.some((section) => section.id === scrollNavSectionId)
    ? scrollNavSectionId
    : normalizedActiveSectionId;

  const navigationAnchorIndex = navigationAnchorSectionId
    ? sections.findIndex((section) => section.id === navigationAnchorSectionId)
    : -1;

  const previousSectionId = navigationAnchorIndex > 0
    ? sections[navigationAnchorIndex - 1].id
    : null;

  const nextSectionId = navigationAnchorIndex >= 0 && navigationAnchorIndex < sections.length - 1
    ? sections[navigationAnchorIndex + 1].id
    : navigationAnchorIndex < 0 && sections.length > 0
      ? sections[0].id
    : null;

  const scrollSectionToTop = useCallback((sectionId: string) => {
    const sectionElement = document.querySelector(`[data-section-id="${sectionId}"]`);
    sectionElement?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setScrollNavSectionId(sectionId);
  }, []);

  const handleFocusPreviousSection = useCallback(() => {
    if (!previousSectionId) return;
    scrollSectionToTop(previousSectionId);
  }, [previousSectionId, scrollSectionToTop]);

  const handleFocusNextSection = useCallback(() => {
    if (!nextSectionId) return;
    scrollSectionToTop(nextSectionId);
  }, [nextSectionId, scrollSectionToTop]);

  const focusLastSectionEditorAtEnd = useCallback(() => {
    for (let index = sections.length - 1; index >= 0; index -= 1) {
      const sectionId = sections[index].id;
      const editor = sectionEditorsRef.current.get(sectionId);
      if (!editor) continue;

      editor.chain().focus('end').run();
      setActiveSectionId(sectionId);
      setHistoryTick((tick) => tick + 1);

      requestAnimationFrame(() => {
        const sectionElement = document.querySelector(`[data-section-id="${sectionId}"]`);
        sectionElement?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      });
      return;
    }
  }, [sections]);

  useEffect(() => {
    const handleFocusLastSection = () => {
      focusLastSectionEditorAtEnd();
    };

    window.addEventListener('goonwriter:focus-last-section-end', handleFocusLastSection);
    return () => {
      window.removeEventListener('goonwriter:focus-last-section-end', handleFocusLastSection);
    };
  }, [focusLastSectionEditorAtEnd]);

  const updateScrollbarThumbStyle = useCallback((scrollTop: number, metrics: { scrollHeight: number; clientHeight: number }) => {
    const thumb = scrollbarThumbRef.current;
    if (!thumb) return;

    const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
    const thumbHeight = maxScrollTop > 0
      ? Math.max(48, (metrics.clientHeight / metrics.scrollHeight) * metrics.clientHeight)
      : metrics.clientHeight;
    const maxThumbTop = Math.max(0, metrics.clientHeight - thumbHeight);
    const thumbTop = maxScrollTop > 0
      ? (scrollTop / maxScrollTop) * maxThumbTop
      : 0;

    thumb.style.height = `${Math.max(24, thumbHeight)}px`;
    thumb.style.transform = `translateY(${thumbTop}px)`;
  }, []);

  const scheduleScrollbarThumbUpdate = useCallback((scrollTop: number, metrics: { scrollHeight: number; clientHeight: number }) => {
    if (scrollRafRef.current != null) {
      cancelAnimationFrame(scrollRafRef.current);
    }

    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      updateScrollbarThumbStyle(scrollTop, metrics);
    });
  }, [updateScrollbarThumbStyle]);

  const updateScrollMetrics = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const pendingRestore = pendingScrollRestoreRef.current;
    if (pendingRestore && selectedStoryId && pendingRestore.storyId === selectedStoryId) {
      pendingRestore.attempts += 1;
      const maxScrollTopForRestore = Math.max(0, container.scrollHeight - container.clientHeight);
      const targetScrollTop = Math.max(0, Math.min(pendingRestore.desiredTop, maxScrollTopForRestore));
      if (Math.abs(container.scrollTop - targetScrollTop) > 1) {
        container.scrollTop = targetScrollTop;
      }

      const settled = Math.abs(container.scrollTop - targetScrollTop) <= 1;
      const canFinalize = settled && (
        maxScrollTopForRestore >= pendingRestore.desiredTop - 1 ||
        pendingRestore.attempts >= 30
      );

      if (canFinalize) {
        pendingScrollRestoreRef.current = null;
      }
    }

    scrollTopRef.current = container.scrollTop;

    const nextMetrics = {
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
    };

    setScrollMetrics((prev) => {
      if (
        prev.scrollHeight === nextMetrics.scrollHeight &&
        prev.clientHeight === nextMetrics.clientHeight
      ) {
        return prev;
      }
      return nextMetrics;
    });

    scheduleScrollbarThumbUpdate(scrollTopRef.current, nextMetrics);
  }, [scheduleScrollbarThumbUpdate, selectedStoryId]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const onScroll = () => {
      scrollTopRef.current = container.scrollTop;
      if (selectedStoryId) {
        scrollPositionByStoryRef.current.set(selectedStoryId, container.scrollTop);
      }
      scheduleScrollbarThumbUpdate(scrollTopRef.current, scrollMetrics);
    };
    const onResize = () => updateScrollMetrics();

    updateScrollMetrics();
    container.addEventListener('scroll', onScroll, { passive: true });

    const resizeObserver = new ResizeObserver(() => updateScrollMetrics());
    resizeObserver.observe(container);
    const content = container.firstElementChild;
    if (content instanceof HTMLElement) {
      resizeObserver.observe(content);
    }

    window.addEventListener('resize', onResize);

    return () => {
      container.removeEventListener('scroll', onScroll);
      resizeObserver.disconnect();
      window.removeEventListener('resize', onResize);
      if (scrollRafRef.current != null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [scheduleScrollbarThumbUpdate, scrollMetrics, updateScrollMetrics]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    const previousStoryId = previousSelectedStoryIdRef.current;

    if (container && previousStoryId) {
      scrollPositionByStoryRef.current.set(previousStoryId, container.scrollTop);
    }

    previousSelectedStoryIdRef.current = selectedStoryId || null;

    if (!container || !selectedStoryId) {
      pendingScrollRestoreRef.current = null;
      return;
    }

    pendingScrollRestoreRef.current = {
      storyId: selectedStoryId,
      desiredTop: scrollPositionByStoryRef.current.get(selectedStoryId) || 0,
      attempts: 0,
    };

    const restoreScrollTop = () => {
      updateScrollMetrics();
    };

    const frame1 = requestAnimationFrame(() => {
      restoreScrollTop();
      requestAnimationFrame(restoreScrollTop);
    });
    const timer = setTimeout(restoreScrollTop, 80);

    return () => {
      cancelAnimationFrame(frame1);
      clearTimeout(timer);
    };
  }, [selectedStoryId, updateScrollMetrics]);

  useEffect(() => {
    return () => {
      const container = scrollContainerRef.current;
      if (!container || !selectedStoryId) return;
      scrollPositionByStoryRef.current.set(selectedStoryId, container.scrollTop);
    };
  }, [selectedStoryId]);

  useEffect(() => {
    scheduleScrollbarThumbUpdate(scrollTopRef.current, scrollMetrics);
  }, [scheduleScrollbarThumbUpdate, scrollMetrics]);

  const maxScrollTop = Math.max(0, scrollMetrics.scrollHeight - scrollMetrics.clientHeight);
  const thumbHeight = maxScrollTop > 0
    ? Math.max(48, (scrollMetrics.clientHeight / scrollMetrics.scrollHeight) * scrollMetrics.clientHeight)
    : scrollMetrics.clientHeight;
  const maxThumbTop = Math.max(0, scrollMetrics.clientHeight - thumbHeight);

  const handleScrollbarTrackMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const container = scrollContainerRef.current;
    if (!container || maxScrollTop <= 0) return;

    const trackRect = event.currentTarget.getBoundingClientRect();
    const clickY = event.clientY - trackRect.top;
    const targetThumbTop = Math.max(0, Math.min(maxThumbTop, clickY - thumbHeight / 2));
    const targetScrollTop = (targetThumbTop / Math.max(1, maxThumbTop)) * maxScrollTop;
    container.scrollTop = targetScrollTop;
  }, [maxScrollTop, maxThumbTop, thumbHeight]);

  const handleScrollbarThumbMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const container = scrollContainerRef.current;
    if (!container || maxScrollTop <= 0) return;

    event.preventDefault();
    event.stopPropagation();
    setIsScrollbarDragging(true);

    const startY = event.clientY;
    const startScrollTop = container.scrollTop;
    const thumbTravel = Math.max(1, maxThumbTop);

    const handleMouseMove = (moveEvent: MouseEvent) => {
      const deltaY = moveEvent.clientY - startY;
      const scrollDelta = (deltaY / thumbTravel) * maxScrollTop;
      container.scrollTop = Math.max(0, Math.min(maxScrollTop, startScrollTop + scrollDelta));
    };

    const handleMouseUp = () => {
      setIsScrollbarDragging(false);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  }, [maxScrollTop, maxThumbTop]);

  useEffect(() => {
    if (!normalizedActiveSectionId) return;
    setScrollNavSectionId(null);
  }, [normalizedActiveSectionId]);

  const cancelCompletions = useCallback((options?: { refocusEditor?: boolean }) => {
    const editorToRefocus = options?.refocusEditor ? completionEditorRef.current : null;

    completionAbortControllers.current.forEach((controller) => controller.abort());
    completionAbortControllers.current.clear();
    completionActiveRef.current = false;
    setCompletionVisible(false);
    setCompletionItems([]);
    setCompletionSelectedIndex(0);

    if (editorToRefocus) {
      requestAnimationFrame(() => {
        editorToRefocus.chain().focus().run();
      });
    }

    completionEditorRef.current = null;
  }, []);

  const handleUndo = useCallback(() => {
    if (!selectedStory) return;
    const generationSnapshot = consumeGenerationUndo({ storyId: selectedStory.id });
    if (generationSnapshot) {
      clearPendingSectionUpdates();
      sectionsRef.current = generationSnapshot.sections;
      updateStory(generationSnapshot.storyId, {
        sections: generationSnapshot.sections,
      });
      setHistoryTick((t) => t + 1);
      return;
    }
    if (!activeEditor) return;
    activeEditor.chain().focus().undo().run();
    setHistoryTick((t) => t + 1);
  }, [activeEditor, clearPendingSectionUpdates, consumeGenerationUndo, selectedStory, updateStory]);

  const handleRegenerate = useCallback(() => {
    if (!selectedStory || !selectedModel) return;
    if (!selectedModel.baseUrl.trim()) {
      alert('Select a configured API provider for this model.');
      return;
    }

    cancelCompletions();

    const wasGenerating = useGenerationStore.getState().isGenerating;
    if (wasGenerating) {
      stopStoryGeneration();
      const generationSnapshot = consumeGenerationUndo({ force: true, storyId: selectedStory.id });
      if (generationSnapshot) {
        clearPendingSectionUpdates();
        sectionsRef.current = generationSnapshot.sections;
        updateStory(generationSnapshot.storyId, {
          sections: generationSnapshot.sections,
        });
        setHistoryTick((t) => t + 1);
      } else if (activeEditor?.can().undo()) {
        flushPendingSectionUpdates();
        if (!activeEditor.isEditable) {
          activeEditor.setEditable(true);
        }
        activeEditor.chain().focus().undo().run();
        flushPendingSectionUpdates();
        setHistoryTick((t) => t + 1);
      }
    } else {
      const generationSnapshot = consumeGenerationUndo({ storyId: selectedStory.id });
      if (generationSnapshot) {
        clearPendingSectionUpdates();
        sectionsRef.current = generationSnapshot.sections;
        updateStory(generationSnapshot.storyId, {
          sections: generationSnapshot.sections,
        });
        setHistoryTick((t) => t + 1);
      } else if (activeEditor?.can().undo()) {
        flushPendingSectionUpdates();
        activeEditor.chain().focus().undo().run();
        flushPendingSectionUpdates();
        setHistoryTick((t) => t + 1);
      } else {
        return;
      }
    }

    void startStoryGeneration();
  }, [
    activeEditor,
    cancelCompletions,
    clearPendingSectionUpdates,
    consumeGenerationUndo,
    flushPendingSectionUpdates,
    selectedModel,
    selectedStory,
    updateStory,
  ]);

  const acceptCompletion = useCallback((index: number) => {
    const item = completionItemsRef.current[index];
    const editor = completionEditorRef.current;
    if (!item || !item.text || !editor) return;

    cancelCompletions();
    if (editor.schema.marks[AUTHORSHIP_MARK_NAME]) {
      const apiModelId = completionModels.find((m) => m.id === item.modelId)?.modelId?.trim() || item.modelId;
      editor
        .chain()
        .focus()
        .setMeta(AUTHORSHIP_PRESERVE_META, true)
        .insertContent(buildMarkedInsertionContent(item.text, apiModelId))
        .run();
    } else {
      editor.chain().focus().insertContent(item.text).run();
    }
  }, [cancelCompletions, completionModels]);

  const startCompletionRequests = useCallback((editor: Editor) => {
    if (isGenerating) return;

    const enabledModels = getEnabledCompletionModels();
    if (enabledModels.length === 0) return;

    const from = editor.state.selection.from;
    const textBeforeCursor = editor.state.doc.textBetween(0, from, '\n\n');
    const defaultContextLen = 1000;
    const contextLength = enabledModels[0]?.contextLength || defaultContextLen;
    const context = textBeforeCursor.slice(-contextLength);
    if (!context.trim()) return;

    cancelCompletions();
    completionActiveRef.current = true;
    completionEditorRef.current = editor;

    const coords = editor.view.coordsAtPos(from);
    setCompletionPosition({ top: coords.bottom + 4, left: coords.left });
    setCompletionSelectedIndex(0);

    const initialItems: CompletionItem[] = enabledModels.map((model) => ({
      modelId: model.id,
      modelName: model.name,
      text: '',
      isLoading: true,
    }));
    setCompletionItems(initialItems);
    setCompletionVisible(true);

    enabledModels.forEach((model: ResolvedCompletionModelConfig) => {
      const controller = new AbortController();
      completionAbortControllers.current.set(model.id, controller);

      streamSentenceCompletion(model, context, {
        onChunk: (fullText) => {
          if (!completionActiveRef.current) return;
          setCompletionItems((prev) =>
            prev.map((item) =>
              item.modelId === model.id
                ? { ...item, text: fullText }
                : item
            )
          );
        },
        onUsage: (usage) => {
          accumulateCompletionCost(model.id, usage.cost || 0, usage.total_tokens || 0);
        },
        onError: (error) => {
          if (!completionActiveRef.current) return;
          setCompletionItems((prev) =>
            prev.map((item) =>
              item.modelId === model.id
                ? { ...item, isLoading: false, error }
                : item
            )
          );
        },
        onComplete: (finalText) => {
          if (!completionActiveRef.current) return;
          setCompletionItems((prev) =>
            prev.map((item) =>
              item.modelId === model.id
                ? { ...item, text: finalText, isLoading: false }
                : item
            )
          );
        },
      }, controller.signal)
        .finally(() => {
          completionAbortControllers.current.delete(model.id);
        });
    });
  }, [accumulateCompletionCost, cancelCompletions, getEnabledCompletionModels, isGenerating]);

  const handleCompletionKeyDown = useCallback((editor: Editor, event: KeyboardEvent): boolean => {
    if (completionActiveRef.current) {
      if (event.key === 'Escape' || event.key === 'Esc') {
        cancelCompletions({ refocusEditor: true });
        return true;
      }
      if (event.key === 'ArrowDown') {
        setCompletionSelectedIndex((prev) =>
          prev < completionItemsRef.current.length - 1 ? prev + 1 : 0
        );
        return true;
      }
      if (event.key === 'ArrowUp') {
        setCompletionSelectedIndex((prev) =>
          prev > 0 ? prev - 1 : completionItemsRef.current.length - 1
        );
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        acceptCompletion(completionSelectedIndexRef.current);
        return true;
      }
      return false;
    }

    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      startCompletionRequests(editor);
      return true;
    }

    return false;
  }, [acceptCompletion, cancelCompletions, startCompletionRequests]);

  useEffect(() => {
    completionItemsRef.current = completionItems;
  }, [completionItems]);

  useEffect(() => {
    completionSelectedIndexRef.current = completionSelectedIndex;
  }, [completionSelectedIndex]);

  useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      if (!completionActiveRef.current) return;
      const popup = document.querySelector('.completion-popup');
      if (popup && !popup.contains(event.target as Node)) {
        cancelCompletions();
      }
    };

    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [cancelCompletions]);

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (!completionActiveRef.current) return;

      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        cancelCompletions({ refocusEditor: true });
        return;
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        setCompletionSelectedIndex((prev) =>
          prev < completionItemsRef.current.length - 1 ? prev + 1 : 0
        );
        return;
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        setCompletionSelectedIndex((prev) =>
          prev > 0 ? prev - 1 : completionItemsRef.current.length - 1
        );
        return;
      }

      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        acceptCompletion(completionSelectedIndexRef.current);
      }
    };

    document.addEventListener('keydown', handleGlobalKeyDown, true);
    return () => document.removeEventListener('keydown', handleGlobalKeyDown, true);
  }, [acceptCompletion, cancelCompletions]);

  const handleEditorBlur = useCallback((event: FocusEvent | null) => {
    flushPendingSectionUpdates();

    if (!completionActiveRef.current) return;

    const nextTarget = (event?.relatedTarget as Node | null) ?? null;
    const popup = document.querySelector('.completion-popup');
    const movedIntoPopup = !!(nextTarget && popup && popup.contains(nextTarget));
    if (movedIntoPopup) return;

    cancelCompletions({ refocusEditor: !nextTarget });
  }, [cancelCompletions, flushPendingSectionUpdates]);

  useEffect(() => {
    return () => {
      cancelCompletions();
    };
  }, [cancelCompletions]);

  useEffect(() => {
    cancelCompletions();
    flushPendingSectionUpdates();
  }, [selectedStoryId, cancelCompletions, flushPendingSectionUpdates]);

  useEffect(() => {
    return () => {
      flushPendingSectionUpdates();
    };
  }, [flushPendingSectionUpdates]);

  if (!selectedStory) {
    return (
      <div className="flex-1 flex flex-col bg-white relative min-w-0">
        <div className="absolute top-3 left-3 z-30">
          {isLeftCollapsed && onExpandLeft && (
            <button
              onClick={onExpandLeft}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-gray-300 bg-white text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50 hover:text-gray-900 transition-colors"
              title="Expand Left Sidebar (Library)"
              aria-label="Expand Left Sidebar"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 5l7 7-7 7M5 5l7 7-7 7" />
              </svg>
              <span>Library</span>
            </button>
          )}
        </div>
        <div className="absolute top-3 right-3 z-30">
          {isRightCollapsed && onExpandRight && (
            <button
              onClick={onExpandRight}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-gray-300 bg-white text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50 hover:text-gray-900 transition-colors"
              title="Expand Right Sidebar (LLM Controls)"
              aria-label="Expand Right Sidebar"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
              </svg>
              <span>LLM Controls</span>
            </button>
          )}
        </div>
        <div className="flex-1 flex items-center justify-center">
          <div className="text-center text-gray-400">
            <svg className="w-16 h-16 mx-auto mb-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1}
                d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
              />
            </svg>
            <p className="text-lg">Select a story to start writing</p>
            <p className="text-sm mt-2">Or create a new one using the sidebar</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col bg-white overflow-hidden min-w-0">
      <div className="px-4 py-2.5 border-b border-gray-200 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {isLeftCollapsed && onExpandLeft && (
            <button
              onClick={onExpandLeft}
              className="inline-flex items-center gap-1 p-1.5 rounded-md border border-gray-300 bg-white text-gray-700 shadow-sm hover:bg-gray-50 hover:text-gray-900 transition-colors shrink-0"
              title="Expand Left Sidebar (Library)"
              aria-label="Expand Left Sidebar"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 5l7 7-7 7M5 5l7 7-7 7" />
              </svg>
              <span className="text-xs font-medium hidden sm:inline">Library</span>
            </button>
          )}
          <h1 className="text-lg font-semibold text-gray-800 truncate">{selectedStory.name}</h1>
          {(() => {
            if (!selectedStory.originalStoryId) return null;
            const originStory = stories.find((s) => s.id === selectedStory.originalStoryId);
            if (!originStory) return null;
            return (
              <button
                onClick={() => setSelectedStory(originStory.id)}
                className="hidden md:flex items-center gap-1 text-xs text-gray-400 hover:text-gray-600 transition-colors shrink-0"
                title={`Cloned from: ${originStory.name}`}
              >
                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
                <span className="truncate max-w-[150px]">cloned from {originStory.name}</span>
              </button>
            );
          })()}
          <div className="flex items-center gap-1 ml-1 shrink-0">
            <button
              onClick={handleUndo}
              disabled={!canUndo || isGenerating}
              className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              title="Undo (Ctrl+Z)"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h10a5 5 0 015 5v2M3 10l4-4M3 10l4 4" />
              </svg>
            </button>
            <button
              onClick={() => {
                if (!activeEditor) return;
                activeEditor.chain().focus().redo().run();
                setHistoryTick((t) => t + 1);
              }}
              disabled={!canRedo || isGenerating}
              className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              title="Redo (Ctrl+Y)"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 10H11a5 5 0 00-5 5v2M21 10l-4-4M21 10l-4 4" />
              </svg>
            </button>
            <button
              type="button"
              onClick={handleRegenerate}
              disabled={!canRegenerate}
              className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-gray-300 text-gray-600 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              title={
                !selectedModel
                  ? 'Select a model to regenerate'
                  : isGenerating
                    ? 'Stop current generation, undo, and generate again'
                    : canUndo
                      ? 'Undo and generate again'
                      : 'Nothing to undo before regenerating'
              }
              aria-label="Regenerate"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              <span>Regenerate</span>
            </button>
            <button
              type="button"
              onClick={handleCreateUserTurn}
              className="px-2 py-1 text-xs rounded border border-gray-300 text-gray-600 hover:bg-gray-100"
              title="Create new user section + following assistant section from template"
            >
              New User Turn
            </button>
            <button
              onClick={() => {
                setTemplateDraft(userCommandTemplate);
                setShowTemplateEditor(true);
              }}
              className="p-1.5 rounded text-gray-500 hover:text-gray-700 hover:bg-gray-100 transition-colors"
              title="Configure user command template"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => {
                setShowAuthorshipHighlights((prev) => {
                  const next = !prev;
                  if (!next) setHoveredAuthorship(null);
                  return next;
                });
              }}
              className={`inline-flex items-center gap-1 px-2 py-1 text-xs rounded border transition-colors ${
                showAuthorshipHighlights
                  ? 'border-blue-300 bg-blue-50 text-blue-700 font-medium'
                  : 'border-gray-300 text-gray-600 hover:bg-gray-100'
              }`}
              title={showAuthorshipHighlights ? 'Hide authorship highlights' : 'Highlight LLM-authored text'}
              aria-pressed={showAuthorshipHighlights}
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
              </svg>
              <span>Authorship</span>
            </button>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {isGenerating && (
            <span className="text-sm text-blue-600 flex items-center gap-2">
              <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" fill="none" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
              </svg>
              <span className="hidden sm:inline">Generating...</span>
            </span>
          )}
          {isRightCollapsed && onExpandRight && (
            <button
              onClick={onExpandRight}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-gray-300 bg-white text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50 hover:text-gray-900 transition-colors"
              title="Expand Right Sidebar (LLM Controls)"
              aria-label="Expand Right Sidebar"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
              </svg>
              <span className="hidden sm:inline">LLM Controls</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 relative">
        <div
          ref={scrollContainerRef}
          className={`h-full min-h-0 overflow-y-auto story-scroll-container${showAuthorshipHighlights ? ' authorship-highlights-active' : ''}`}
          onMouseMove={(event) => {
            if (!showAuthorshipHighlights) return;
            const target = event.target as HTMLElement | null;
            const span = target?.closest<HTMLElement>('[data-authorship-model]');
            const modelId = span?.getAttribute('data-authorship-model');
            if (modelId) {
              setHoveredAuthorship({ modelId, x: event.clientX, y: event.clientY });
            } else if (hoveredAuthorship) {
              setHoveredAuthorship(null);
            }
          }}
          onMouseLeave={() => {
            if (hoveredAuthorship) setHoveredAuthorship(null);
          }}
          onScroll={() => {
            if (hoveredAuthorship) setHoveredAuthorship(null);
          }}
        >
          <CompletionPopup
            items={completionItems}
            position={completionPosition}
            selectedIndex={completionSelectedIndex}
            onSelect={acceptCompletion}
            visible={completionVisible}
          />

          {showAuthorshipHighlights && hoveredAuthorship && (
            <div
              className="authorship-tooltip"
              style={{
                left: `${hoveredAuthorship.x}px`,
                top: `${hoveredAuthorship.y - 12}px`,
              }}
            >
              <span
                className="authorship-tooltip-dot"
                data-authorship-color={getModelColorIndex(hoveredAuthorship.modelId)}
              />
              <span>{resolveModelName(hoveredAuthorship.modelId)}</span>
            </div>
          )}

          <div className="max-w-4xl mx-auto px-6 py-4 pr-20 space-y-3">
            {sections.map((section) => (
              <div
                key={section.id}
                id={section.type === 'assistant' ? `assistant-section-${section.id}` : undefined}
                data-section-id={section.id}
                className={`rounded-lg border ${roleStyles[section.type]}`}
              >
              {(() => {
                const collapsible = isCollapsibleSection(section.content);
                const effectiveCollapsed = collapsible && section.collapsed;
                const hasThinkSubsection = section.type === 'assistant';
                const thinkCollapsed = hasThinkSubsection && !expandedThinkSectionIds.has(section.id);
                const thinkingText = (section.thinkingContent || '').trim();
                const hasThinkingContent = thinkingText.length > 0;

                return (
                  <>
              <div className="px-3 py-2 flex items-center justify-between border-b border-black/10">
                <span className="text-xs font-semibold uppercase tracking-wide text-gray-700 flex items-center gap-2">
                  {section.type}
                </span>
                <div className="flex items-center gap-2">
                  {collapsible && (
                    <button
                      onClick={() => updateSection(section.id, { collapsed: !section.collapsed })}
                      className="inline-flex items-center gap-1.5 rounded-md border border-black/10 bg-white/70 px-2 py-1 text-xs text-gray-700 hover:bg-white"
                      title={effectiveCollapsed ? 'Expand section' : 'Collapse section'}
                    >
                      <svg className={`h-3.5 w-3.5 transition-transform ${effectiveCollapsed ? '' : 'rotate-180'}`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                        <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.94a.75.75 0 011.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
                      </svg>
                      {effectiveCollapsed ? 'Expand' : 'Collapse'}
                    </button>
                  )}

                  {collapsible && <div className="mx-1 h-4 w-px bg-black/10" />}

                  {pendingRemoveSectionId === section.id ? (
                    <>
                      <button
                        onClick={() => removeSection(section.id)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-red-300 bg-red-50 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-100"
                        disabled={!canRemoveSection(section) || isGenerating}
                        title="Confirm remove section"
                      >
                        <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                          <path fillRule="evenodd" d="M16.704 5.29a1 1 0 010 1.42l-7.996 8a1 1 0 01-1.415 0L3.296 10.71a1 1 0 011.415-1.42L8 12.586l7.289-7.296a1 1 0 011.415 0z" clipRule="evenodd" />
                        </svg>
                        Confirm
                      </button>
                      <button
                        onClick={() => setPendingRemoveSectionId(null)}
                        className="inline-flex items-center rounded-md border border-black/10 bg-white/70 px-2 py-1 text-xs text-gray-600 hover:bg-white"
                        title="Cancel remove"
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={() => {
                          if (!canDeleteFollowingSections(section.id)) return;
                          if (confirm('Delete all sections after this one?')) {
                            deleteFollowingSections(section.id);
                          }
                        }}
                        className="inline-flex items-center gap-1.5 rounded-md border border-amber-200 bg-white/70 px-2 py-1 text-xs text-amber-800 hover:bg-amber-50 disabled:border-gray-200 disabled:text-gray-300 disabled:hover:bg-white/70"
                        disabled={!canDeleteFollowingSections(section.id) || isGenerating}
                        title={canDeleteFollowingSections(section.id) ? 'Delete all sections after this one' : 'No following sections'}
                      >
                        <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                          <path d="M3.5 4.75A.75.75 0 014.25 4h11.5a.75.75 0 010 1.5H4.25a.75.75 0 01-.75-.75zm2.75 3a.75.75 0 01.75.75v6a.75.75 0 01-1.5 0v-6a.75.75 0 01.75-.75zm4.5 0a.75.75 0 01.75.75v6a.75.75 0 01-1.5 0v-6a.75.75 0 01.75-.75zm4.5 0a.75.75 0 01.75.75v6a.75.75 0 01-1.5 0v-6a.75.75 0 01.75-.75z" />
                          <path d="M2.5 16a.75.75 0 01.75-.75h13.5a.75.75 0 010 1.5H3.25A.75.75 0 012.5 16z" />
                        </svg>
                        Delete Following
                      </button>
                      <button
                        onClick={() => setPendingRemoveSectionId(section.id)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-white/70 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:border-gray-200 disabled:text-gray-300 disabled:hover:bg-white/70"
                        disabled={!canRemoveSection(section) || isGenerating}
                        title={canRemoveSection(section) ? 'Remove section' : 'Cannot remove the last section of this type'}
                      >
                        <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                          <path fillRule="evenodd" d="M8.257 3.099c.366-.446.92-.707 1.5-.707h.486c.58 0 1.134.261 1.5.707l.633.773h2.624a.75.75 0 010 1.5h-.73l-.565 9.03a2 2 0 01-1.997 1.875H8.292a2 2 0 01-1.997-1.875l-.565-9.03H5a.75.75 0 010-1.5h2.624l.633-.773zM9 8.25a.75.75 0 011.5 0v5a.75.75 0 01-1.5 0v-5zm3 0a.75.75 0 011.5 0v5a.75.75 0 01-1.5 0v-5z" clipRule="evenodd" />
                        </svg>
                        Remove
                      </button>
                    </>
                  )}
                </div>
              </div>

              {effectiveCollapsed ? (
                <div
                  className="px-3 py-2 cursor-pointer"
                  onClick={() => updateSection(section.id, { collapsed: false })}
                  title="Click to expand section"
                >
                  <SectionCollapsedPreview section={section} />
                </div>
              ) : (
                <div className="px-3 py-2">
                  {section.type === 'assistant' && (
                    <div className="mb-3 rounded-md border border-violet-200 bg-violet-50/50">
                      <div
                        className={`px-3 py-2 flex items-center justify-between ${thinkCollapsed ? 'cursor-pointer hover:bg-violet-100/40' : ''} ${thinkCollapsed ? '' : 'border-b border-violet-200/70'}`}
                        onClick={thinkCollapsed ? () => toggleThinkCollapsed(section.id) : undefined}
                        title={thinkCollapsed ? 'Click to expand thinking subsection' : undefined}
                      >
                        <div className="inline-flex items-center gap-2">
                          <span className="text-[11px] font-semibold uppercase tracking-wide text-violet-700">Thinking</span>
                          {thinkCollapsed && (
                            !hasThinkingContent  && <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium tracking-normal normal-case bg-gray-100 text-gray-600 border border-gray-200">
                                Empty
                            </span>
                          )}
                        </div>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleThinkCollapsed(section.id);
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-violet-200 bg-white/80 px-2 py-0.5 text-[11px] text-violet-700 hover:bg-white"
                          title={thinkCollapsed ? 'Expand thinking subsection' : 'Collapse thinking subsection'}
                        >
                          {thinkCollapsed ? 'Expand' : 'Collapse'}
                        </button>
                      </div>

                      {thinkCollapsed ? (
                        <div className="h-0" aria-hidden="true" />
                      ) : (
                        <div className="px-3 py-2">
                          <SectionInlineEditor
                            sectionId={`${section.id}:think`}
                            section={{
                              ...section,
                              content: section.thinkingContent || '',
                            }}
                            isGenerating={isGenerating}
                            onFocus={() => {
                              setActiveSectionId(`${section.id}:think`);
                              setHistoryTick((t) => t + 1);
                            }}
                            onBlur={handleEditorBlur}
                            onChange={(content) => scheduleSectionTextUpdate(section.id, { thinkingContent: content })}
                            onEditorReady={handleEditorReady}
                            onKeyDown={handleCompletionKeyDown}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <SectionInlineEditor
                    sectionId={section.id}
                    section={section}
                    isGenerating={isGenerating}
                    trackAuthorship={section.type === 'assistant'}
                    onFocus={() => {
                      setActiveSectionId(section.id);
                      setHistoryTick((t) => t + 1);
                      if (pendingCaret?.sectionId === section.id) {
                        setPendingCaret(null);
                      }
                    }}
                    onBlur={handleEditorBlur}
                    onChange={(content, authorship) => {
                      if (section.type === 'assistant') {
                        scheduleSectionTextUpdate(section.id, {
                          content,
                          authorship: authorship && authorship.length > 0 ? authorship : undefined,
                        });
                      } else {
                        scheduleSectionTextUpdate(section.id, { content });
                      }
                    }}
                    focusIndex={pendingCaret?.sectionId === section.id ? pendingCaret.index : null}
                    onEditorReady={handleEditorReady}
                    onKeyDown={handleCompletionKeyDown}
                  />
                </div>
              )}
                  </>
                );
              })()}
              </div>
            ))}
          </div>
        </div>


        <div
          className="absolute top-2 bottom-2 right-1 z-20 w-8 flex items-center justify-center"
          onMouseDown={handleScrollbarTrackMouseDown}
        >
          <div className="story-custom-scrollbar-track">
            <div
              ref={scrollbarThumbRef}
              className={`story-custom-scrollbar-thumb ${isScrollbarDragging ? 'is-dragging' : ''}`}
              style={{ height: `${Math.max(24, thumbHeight)}px`, transform: 'translateY(0px)' }}
              onMouseDown={handleScrollbarThumbMouseDown}
            />
          </div>
        </div>

        <div className="absolute right-12 top-1/2 -translate-y-1/2 z-20 flex flex-col gap-2">
          <button
            type="button"
            onClick={handleFocusPreviousSection}
            disabled={!previousSectionId}
            className="w-8 h-8 inline-flex items-center justify-center rounded-full border border-gray-300 bg-white text-gray-700 shadow-sm hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
            title="Focus previous section"
            aria-label="Focus previous section"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 15l7-7 7 7" />
            </svg>
          </button>
          <button
            type="button"
            onClick={handleFocusNextSection}
            disabled={!nextSectionId}
            className="w-8 h-8 inline-flex items-center justify-center rounded-full border border-gray-300 bg-white text-gray-700 shadow-sm hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
            title="Focus next section"
            aria-label="Focus next section"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
        </div>
      </div>

      <div className="px-6 py-2 border-t border-gray-200 bg-gray-50 text-xs text-gray-600 flex items-center justify-between">
        <div>
          <span className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-gray-400"></span>
            Structured story sections enabled
          </span>
        </div>
        <div className="flex items-center gap-3">
          {(selectedStory.totalCost > 0 || selectedStory.totalTokens > 0) && (
            <div className="text-gray-400 font-mono" title="Accumulated generation cost and tokens for this story">
              {selectedStory.totalTokens.toLocaleString()} tokens |
              {selectedStory.totalCost > 0 && (
                <span className="ml-2">{selectedStory.totalCost < 0.1 ? `${(selectedStory.totalCost * 100).toFixed(3)}¢` : `$${selectedStory.totalCost.toFixed(3)}`}</span>
              )}
            </div>
          )}
        </div>
      </div>

      {showTemplateEditor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={() => setShowTemplateEditor(false)}>
          <div className="bg-white rounded-lg shadow-xl w-[480px] p-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-gray-700 mb-2">User Command Template</h3>
            <p className="text-xs text-gray-500 mb-3">
              Use <code className="bg-gray-100 px-1 rounded">{'{cursor}'}</code> to mark where cursor should land. Use <code className="bg-gray-100 px-1 rounded">\n</code> for newlines.
            </p>
            <textarea
              value={templateDraft}
              onChange={(e) => setTemplateDraft(e.target.value)}
              className="w-full h-32 px-3 py-2 text-sm font-mono border border-gray-300 rounded-md focus:ring-1 focus:ring-blue-500 focus:border-blue-500 resize-none"
              spellCheck={false}
            />
            <div className="flex justify-between items-center mt-3">
              <button onClick={() => setTemplateDraft('{cursor}')} className="text-xs text-gray-500 hover:text-gray-700 underline">
                Reset to default
              </button>
              <div className="flex gap-2">
                <button onClick={() => setShowTemplateEditor(false)} className="px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded-md">
                  Cancel
                </button>
                <button
                  onClick={() => {
                    setUserCommandTemplate(templateDraft);
                    setShowTemplateEditor(false);
                  }}
                  className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-md hover:bg-blue-700"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

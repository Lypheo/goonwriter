import { useAppStore, useDataStore, useGenerationStore, useModelStore, useProviderStore } from '../stores';
import { streamChatCompletion, streamCompletion } from './llmService';
import { storySectionsToChatMessages, storySectionsToGenerationPrompt } from './storySections';
import { createPrefillFilter, splitStreamedContent } from './streamedContent';
import { appendAuthorshipSpan } from './authorship';
import { createId } from './id';
import type { OpenRouterProviderInfo } from './apiService';
import type { CompletionChunk, ResolvedModelConfig, StorySection } from '../types';

let latestPromptTokenEstimate = 0;
let latestCompletionTokenEstimate = 0;

export function ensureAssistantTail(inputSections: StorySection[]): { sections: StorySection[]; assistantIndex: number } {
  const next = inputSections.map((section) => ({ ...section }));
  const lastIndex = next.length - 1;

  if (lastIndex < 0) {
    next.push(
      { id: createId(), type: 'system', content: '', thinkingContent: '', collapsed: false },
      { id: createId(), type: 'user', content: '', thinkingContent: '', collapsed: false },
      { id: createId(), type: 'assistant', content: '', thinkingContent: '', collapsed: false }
    );
    return { sections: next, assistantIndex: 2 };
  }

  if (next[lastIndex].type === 'assistant') {
    return { sections: next, assistantIndex: lastIndex };
  }

  next.push({ id: createId(), type: 'assistant', content: '', thinkingContent: '', collapsed: false });
  return { sections: next, assistantIndex: next.length - 1 };
}

export function getSelectedResolvedModel(): ResolvedModelConfig | null {
  const modelConfig = useModelStore.getState().getSelectedModel();
  if (!modelConfig || modelConfig.enabled === false) return null;
  const provider = useProviderStore.getState().providers.find((item) => item.id === modelConfig.providerId);
  return {
    ...modelConfig,
    baseUrl: provider?.baseUrl || '',
    token: provider?.token || '',
  };
}

export async function startStoryGeneration(): Promise<void> {
  const generationStore = useGenerationStore.getState();
  if (generationStore.isGenerating) return;

  const selectedModel = getSelectedResolvedModel();
  const selectedStoryId = useAppStore.getState().selectedStoryId;
  const selectedStory = useDataStore.getState().stories.find((story) => story.id === selectedStoryId);
  if (!selectedModel || !selectedStory) return;

  if (!selectedModel.baseUrl.trim()) {
    alert('Select a configured API provider for this model.');
    return;
  }

  const { samplingParams, markModelGenerated } = useModelStore.getState();
  const { updateStory } = useDataStore.getState();
  const { disableThinking, startGeneration, markGenerationChanged, stopGeneration, setResponseMetadata } = generationStore;

  const selectedProviderKey = selectedModel.selectedProvider?.trim() || 'auto';
  const storedChatPreference = selectedModel.chatCompletionByProvider?.[selectedProviderKey] ?? false;
  const effectiveUseChatCompletion = storedChatPreference || !!selectedModel.chatOnly;

  const storyId = selectedStory.id;
  const preGenerationSections = selectedStory.sections || [];
  const ensured = ensureAssistantTail(preGenerationSections);
  let workingSections = ensured.sections;
  const assistantIndex = ensured.assistantIndex;
  const assistantBaseContent = workingSections[assistantIndex].content || '';
  const assistantBaseThinking = workingSections[assistantIndex].thinkingContent || '';
  const assistantBaseAuthorship = workingSections[assistantIndex].authorship || [];
  const generationModelId = selectedModel.modelId.trim() || selectedModel.id;
  const thinkTagPrefix = selectedModel.instructionTemplate.thinkTagPrefix || '<think>';
  const thinkTagSuffix = selectedModel.instructionTemplate.thinkTagSuffix || '</think>';
  const thinkState = { inThink: false, buffer: '' };
  const responseFilter = createPrefillFilter(effectiveUseChatCompletion ? assistantBaseContent : '');
  // The prompt builder trims thinking before sending it to the provider.
  // Separate filters handle echoes in either channel, even if both are returned.
  const thinkingPrefill = effectiveUseChatCompletion ? assistantBaseThinking.trim() : '';
  const rawThinkingFilter = createPrefillFilter(thinkingPrefill);
  const explicitThinkingFilter = createPrefillFilter(thinkingPrefill);
  let generatedResponse = '';
  let generatedThinking = '';

  let chatMessages: { role: 'system' | 'user' | 'assistant'; content: string }[] | null = null;
  if (effectiveUseChatCompletion) {
    chatMessages = storySectionsToChatMessages(workingSections);
    if (!chatMessages.some((message) => message.role === 'user')) {
      alert('Cannot use chat format: at least one user section with content is required.');
      return;
    }
  }

  updateStory(storyId, {
    sections: workingSections,
  });

  const abortController = startGeneration({
    storyId,
    sections: preGenerationSections,
  });
  const runId = useGenerationStore.getState().generationRunId;
  markModelGenerated(selectedModel.id);

  const isCurrentRun = () => {
    const state = useGenerationStore.getState();
    return !abortController.signal.aborted && state.isGenerating && state.generationRunId === runId;
  };

  let charCount = 0;
  const startTime = Date.now();
  let firstChunkAt: number | null = null;
  latestPromptTokenEstimate = 0;
  latestCompletionTokenEstimate = 0;

  const callbacks = {
    onChunk: (data: { text: string; reasoning: string }) => {
      if (!isCurrentRun()) return;
      if (firstChunkAt === null) {
        firstChunkAt = Date.now();
        setResponseMetadata({ latencyMs: firstChunkAt - startTime });
      }
      // Split raw text into response vs reasoning, then merge in explicit reasoning field if provided.
      const parsed = splitStreamedContent(data.text, thinkState, thinkTagPrefix, thinkTagSuffix);
      generatedResponse += responseFilter.push(parsed.responsePart);
      generatedThinking += rawThinkingFilter.push(parsed.thinkingPart);
      generatedThinking += explicitThinkingFilter.push(data.reasoning);

      if (generatedResponse || generatedThinking) {
        markGenerationChanged();
      }

      charCount = `${generatedResponse} ${generatedThinking}`.length;

      const elapsedSeconds = (Date.now() - startTime) / 1000;
      const estimatedTokens = charCount / 4.35;
      latestCompletionTokenEstimate = estimatedTokens;
      const tps = elapsedSeconds > 0 ? estimatedTokens / elapsedSeconds : 0;

      const nextContent = `${assistantBaseContent}${generatedResponse}`;
      const nextAuthorship = appendAuthorshipSpan(
        assistantBaseAuthorship,
        assistantBaseContent.length,
        nextContent.length,
        generationModelId,
        nextContent
      );

      workingSections = workingSections.map((section, index) =>
        index === assistantIndex
          ? {
              ...section,
              content: nextContent,
              thinkingContent: `${assistantBaseThinking}${generatedThinking}`,
              ...(nextAuthorship.length > 0 ? { authorship: nextAuthorship } : { authorship: undefined }),
            }
          : section
      );

      updateStory(storyId, {
        sections: workingSections,
      });

      setResponseMetadata({ tokensPerSecond: tps });
    },
    onMetadata: (chunk: CompletionChunk) => {
      if (!isCurrentRun()) return;
      setResponseMetadata({
        id: chunk.id,
        provider: chunk.provider,
        model: chunk.model,
        created: chunk.created,
        finishReason: chunk.choices?.[0]?.finish_reason || null,
        nativeFinishReason: chunk.choices?.[0]?.native_finish_reason || null,
        usage: chunk.usage || null,
        usageIsEstimated: false,
      });

      // Accumulate cost and tokens when usage info is available
      if (chunk.usage) {
        const latestStory = useDataStore.getState().stories.find((story) => story.id === storyId);
        const currentCost = latestStory?.totalCost || 0;
        const currentTokens = latestStory?.totalTokens || 0;
        updateStory(storyId, {
          sections: workingSections,
          totalCost: currentCost + (chunk.usage.cost || 0),
          totalTokens: chunk.usage.total_tokens ?? currentTokens,
        });
      }
    },
    onError: (error: string) => {
      if (!isCurrentRun()) return;
      setResponseMetadata({ error });
      stopGeneration(runId);
    },
    onComplete: () => {
      if (!isCurrentRun()) return;
      if (thinkState.inThink) {
        generatedThinking += rawThinkingFilter.push(thinkState.buffer);
      } else {
        generatedResponse += responseFilter.push(thinkState.buffer);
      }
      thinkState.buffer = '';
      generatedResponse += responseFilter.finish();
      generatedThinking += rawThinkingFilter.finish() + explicitThinkingFilter.finish();
      if (generatedResponse || generatedThinking) {
        markGenerationChanged();
      }
      const nextContent = `${assistantBaseContent}${generatedResponse}`;
      const nextAuthorship = appendAuthorshipSpan(
        assistantBaseAuthorship,
        assistantBaseContent.length,
        nextContent.length,
        generationModelId,
        nextContent
      );

      workingSections = workingSections.map((section, index) =>
        index === assistantIndex
          ? {
              ...section,
              content: nextContent,
              thinkingContent: `${assistantBaseThinking}${generatedThinking}`,
              ...(nextAuthorship.length > 0 ? { authorship: nextAuthorship } : { authorship: undefined }),
            }
          : section
      );
      updateStory(storyId, {
        sections: workingSections,
      });
      stopGeneration(runId);
    },
  };

  try {
    if (effectiveUseChatCompletion && chatMessages) {
      const promptTextForEstimate = chatMessages.map((message) => message.content).join(' ');
      latestPromptTokenEstimate = promptTextForEstimate.length / 4.35;
      await streamChatCompletion(
        selectedModel,
        chatMessages,
        samplingParams,
        callbacks,
        abortController.signal,
        {
          disableThinking,
        }
      );
    } else {
      const generationPrompt = storySectionsToGenerationPrompt(workingSections, {
        disableThinkingPrefill: selectedModel.disableThinkingPrefill || '</think>',
        disableThinking,
      });
      latestPromptTokenEstimate = generationPrompt.length / 4.35;
      await streamCompletion(
        selectedModel,
        generationPrompt,
        samplingParams,
        callbacks,
        abortController.signal
      );
    }
  } catch (error) {
    if (!isCurrentRun()) return;
    setResponseMetadata({
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    stopGeneration(runId);
  }
}

export function stopStoryGeneration(pricingContext?: {
  pricing?: { prompt: number | null; completion: number | null };
  providers?: OpenRouterProviderInfo[];
}): void {
  const { isGenerating, responseMetadata, setResponseMetadata, stopGeneration } = useGenerationStore.getState();
  const selectedModel = getSelectedResolvedModel();

  if (isGenerating && selectedModel && pricingContext) {
    const existingUsage = responseMetadata?.usage;
    if (!existingUsage) {
      const promptTokens = latestPromptTokenEstimate;
      const completionTokens = latestCompletionTokenEstimate;
      const totalTokens = promptTokens + completionTokens;
      const normalizeKey = (value: string) => value.trim().toLowerCase();
      const responseProvider = responseMetadata?.provider?.trim() || '';
      const providerPricing = responseProvider
        ? pricingContext.providers?.find(
            (provider) => normalizeKey(provider.provider_name || '') === normalizeKey(responseProvider)
          )?.pricing
        : undefined;
      const pricing = providerPricing || pricingContext.pricing;
      if (pricing && (typeof pricing.prompt === 'number' || typeof pricing.completion === 'number')) {
        const promptRate = typeof pricing.prompt === 'number' ? pricing.prompt : 0;
        const completionRate = typeof pricing.completion === 'number' ? pricing.completion : 0;
        const estimatedCost = promptRate * promptTokens + completionRate * completionTokens;
        setResponseMetadata({
          usage: {
            prompt_tokens: Math.round(promptTokens),
            completion_tokens: Math.round(completionTokens),
            total_tokens: Math.round(totalTokens),
            cost: estimatedCost,
          },
          usageIsEstimated: true,
        });
      }
    }
  }

  stopGeneration();
}

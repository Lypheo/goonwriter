import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import { v4 as uuidv4 } from 'uuid';
import type { ModelConfig, InstructionTemplate, SamplingParams, ResponseMetadata, StorySection } from '../types';
import { DEFAULT_SAMPLING_PARAMS } from '../types';
import { fetchData, saveData } from '../services/apiService';
import { useProviderStore } from './providerStore';

const defaultInstructionTemplate: InstructionTemplate = {
  systemPromptPrefix: '',
  systemPromptSuffix: '',
  userTagPrefix: '',
  userTagSuffix: '',
  assistantTagPrefix: '',
  assistantTagSuffix: '',
  thinkTagPrefix: '<think>',
  thinkTagSuffix: '</think>',
  bannedProviders: [],
  allowedQuantizations: [],
  sortOrder: null,
};

interface ModelState {
  models: ModelConfig[];
  selectedModelId: string | null;
  samplingParams: SamplingParams;
  isInitialized: boolean;
  
  // Initialize from server
  initialize: () => Promise<void>;
  
  // Model CRUD
  createModel: (config: Omit<ModelConfig, 'id' | 'createdAt' | 'updatedAt'>) => ModelConfig;
  updateModel: (id: string, updates: Partial<Omit<ModelConfig, 'id' | 'createdAt' | 'updatedAt'>>) => void;
  deleteModel: (id: string) => void;
  duplicateModel: (id: string) => ModelConfig | null;
  
  // Selection
  setSelectedModel: (id: string | null) => void;
  getSelectedModel: () => ModelConfig | null;
  markModelGenerated: (id: string) => void;
  
  // Sampling params
  setSamplingParams: (params: Partial<SamplingParams>) => void;
  resetSamplingParams: () => void;
}

// Debounce save operations
let saveModelsTimeout: ReturnType<typeof setTimeout> | null = null;
let saveSettingsTimeout: ReturnType<typeof setTimeout> | null = null;

const debouncedSaveModels = (models: ModelConfig[]) => {
  if (saveModelsTimeout) clearTimeout(saveModelsTimeout);
  saveModelsTimeout = setTimeout(() => saveData('models', models), 500);
};

const debouncedSaveSettings = (settings: { selectedModelId: string | null; samplingParams: SamplingParams }) => {
  if (saveSettingsTimeout) clearTimeout(saveSettingsTimeout);
  saveSettingsTimeout = setTimeout(() => saveData('settings', settings), 500);
};

export const useModelStore = create<ModelState>()(
  subscribeWithSelector(
    (set, get) => ({
      models: [],
      selectedModelId: null,
      samplingParams: { ...DEFAULT_SAMPLING_PARAMS },
      isInitialized: false,
      
      initialize: async () => {
        if (get().isInitialized) return;
        
        try {
          const [models, settings] = await Promise.all([
            fetchData<ModelConfig[]>('models'),
            fetchData<{ selectedModelId: string | null; samplingParams: SamplingParams }>('settings'),
          ]);

          const normalizedModels = (models || []).map((model) => ({
            ...model,
            enabled: model.enabled ?? true,
            chatOnly: model.chatOnly ?? false,
            disableThinkingPrefill: model.disableThinkingPrefill ?? '</think>',
            selectedProvider: model.selectedProvider ?? null,
            chatCompletionByProvider: model.chatCompletionByProvider || {},
          }));
          
          set({
            models: normalizedModels,
            selectedModelId: settings?.selectedModelId || null,
            samplingParams: settings?.samplingParams || { ...DEFAULT_SAMPLING_PARAMS },
            isInitialized: true,
          });
        } catch (error) {
          console.error('Failed to initialize models:', error);
          set({ isInitialized: true });
        }
      },
      
      createModel: (config) => {
        const now = Date.now();
        const model: ModelConfig = {
          ...config,
          providerId: config.providerId || useProviderStore.getState().providers[0]?.id || '',
          id: uuidv4(),
          selectedProvider: null,
          chatCompletionByProvider: {},
          createdAt: now,
          updatedAt: now,
        };
        set((state) => {
          const newModels = [...state.models, model];
          debouncedSaveModels(newModels);
          return { models: newModels };
        });
        return model;
      },
      
      updateModel: (id, updates) => {
        set((state) => {
          const newModels = state.models.map((m) =>
            m.id === id ? { ...m, ...updates, updatedAt: Date.now() } : m
          );
          debouncedSaveModels(newModels);
          return { models: newModels };
        });
      },
      
      deleteModel: (id) => {
        set((state) => {
          const newModels = state.models.filter((m) => m.id !== id);
          const newSelectedId = state.selectedModelId === id ? null : state.selectedModelId;
          debouncedSaveModels(newModels);
          debouncedSaveSettings({ selectedModelId: newSelectedId, samplingParams: state.samplingParams });
          return {
            models: newModels,
            selectedModelId: newSelectedId,
          };
        });
      },
      
      duplicateModel: (id) => {
        const model = get().models.find((m) => m.id === id);
        if (!model) return null;
        
        const now = Date.now();
        const duplicated: ModelConfig = {
          ...model,
          id: uuidv4(),
          name: `${model.name} (copy)`,
          instructionTemplate: { ...model.instructionTemplate },
          createdAt: now,
          updatedAt: now,
        };
        set((state) => {
          const newModels = [...state.models, duplicated];
          debouncedSaveModels(newModels);
          return { models: newModels };
        });
        return duplicated;
      },
      
      setSelectedModel: (id) => {
        set((state) => {
          debouncedSaveSettings({ selectedModelId: id, samplingParams: state.samplingParams });
          return { selectedModelId: id };
        });
      },
      
      getSelectedModel: () => {
        const state = get();
        return state.models.find((m) => m.id === state.selectedModelId) || null;
      },

      markModelGenerated: (id) => {
        set((state) => {
          const newModels = state.models.map((model) =>
            model.id === id ? { ...model, lastGeneratedAt: Date.now() } : model
          );
          debouncedSaveModels(newModels);
          return { models: newModels };
        });
      },
      
      setSamplingParams: (params) => {
        set((state) => {
          const newParams = { ...state.samplingParams, ...params };
          debouncedSaveSettings({ selectedModelId: state.selectedModelId, samplingParams: newParams });
          return { samplingParams: newParams };
        });
      },
      
      resetSamplingParams: () => {
        set((state) => {
          const newParams = { ...DEFAULT_SAMPLING_PARAMS };
          debouncedSaveSettings({ selectedModelId: state.selectedModelId, samplingParams: newParams });
          return { samplingParams: newParams };
        });
      },
    })
  )
);

// Generation state (not persisted)
interface GenerationState {
  isGenerating: boolean;
  generationRunId: number;
  disableThinking: boolean;
  responseMetadata: ResponseMetadata | null;
  abortController: AbortController | null;
  generationUndo: { storyId: string; sections: StorySection[] } | null;
  generationUndoReady: boolean;
  
  setDisableThinking: (value: boolean) => void;
  startGeneration: (snapshot?: { storyId: string; sections: StorySection[] }) => AbortController;
  markGenerationChanged: () => void;
  consumeGenerationUndo: (options?: { force?: boolean; storyId?: string }) => { storyId: string; sections: StorySection[] } | null;
  stopGeneration: (runId?: number) => void;
  setResponseMetadata: (metadata: Partial<ResponseMetadata>) => void;
  clearResponseMetadata: () => void;
}

export const useGenerationStore = create<GenerationState>()((set, get) => ({
  isGenerating: false,
  generationRunId: 0,
  disableThinking: false,
  responseMetadata: null,
  abortController: null,
  generationUndo: null,
  generationUndoReady: false,

  setDisableThinking: (value) => {
    set({ disableThinking: value });
  },
  
  startGeneration: (snapshot) => {
    const controller = new AbortController();
    const nextRunId = get().generationRunId + 1;
    set({
      isGenerating: true,
      generationRunId: nextRunId,
      abortController: controller,
      generationUndo: snapshot
        ? {
            storyId: snapshot.storyId,
            sections: snapshot.sections.map((section) => ({
              ...section,
              ...(section.authorship
                ? { authorship: section.authorship.map((span) => ({ ...span })) }
                : {}),
            })),
          }
        : null,
      generationUndoReady: false,
      responseMetadata: {
        id: '',
        provider: '',
        model: '',
        created: 0,
        finishReason: null,
        nativeFinishReason: null,
        usage: null,
        usageIsEstimated: false,
        error: null,
        tokensPerSecond: 0,
        latencyMs: null,
        generationStartTime: Date.now(),
        generationEndTime: null,
      },
    });
    return controller;
  },

  markGenerationChanged: () => {
    set({ generationUndoReady: true });
  },

  consumeGenerationUndo: (options) => {
    const state = get();
    if (!state.generationUndo) return null;
    if (!options?.force && !state.generationUndoReady) return null;
    if (options?.storyId && state.generationUndo.storyId !== options.storyId) return null;
    set({ generationUndo: null, generationUndoReady: false });
    return state.generationUndo;
  },
  
  stopGeneration: (runId) => {
    const state = get();
    if (runId !== undefined && state.generationRunId !== runId) {
      return;
    }
    const controller = state.abortController;
    if (controller) {
      controller.abort();
    }
    set((current) => ({
      isGenerating: false,
      abortController: null,
      responseMetadata: current.responseMetadata
        ? { ...current.responseMetadata, generationEndTime: Date.now() }
        : null,
    }));
  },
  
  setResponseMetadata: (metadata) => {
    set((state) => ({
      responseMetadata: state.responseMetadata
        ? { ...state.responseMetadata, ...metadata }
        : null,
    }));
  },
  
  clearResponseMetadata: () => {
    set({ responseMetadata: null });
  },
}));

export { defaultInstructionTemplate };

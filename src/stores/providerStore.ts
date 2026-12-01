import { create } from 'zustand';
import { v4 as uuidv4 } from 'uuid';
import type {
  ApiProviderProfile,
  CompletionModelConfig,
  CompletionSettings,
} from '../types';
import { fetchData, saveData } from '../services/apiService';

interface ProviderState {
  providers: ApiProviderProfile[];
  isInitialized: boolean;
  initialize: () => Promise<void>;
  createProvider: (provider: Omit<ApiProviderProfile, 'id'>) => ApiProviderProfile;
  updateProvider: (id: string, updates: Partial<Omit<ApiProviderProfile, 'id'>>) => void;
  deleteProvider: (id: string) => void;
}

interface LegacyModelConfig {
  id: string;
  providerId?: string;
  baseUrl?: string;
  token?: string;
}

function providerNameFromUrl(baseUrl: string, existingNames: Set<string>): string {
  let baseName = 'Custom Provider';
  try {
    baseName = new URL(baseUrl).hostname.replace(/^www\./, '') || baseName;
  } catch {
    // Keep the generic name for non-URL legacy values.
  }

  let name = baseName;
  let suffix = 2;
  while (existingNames.has(name.toLowerCase())) {
    name = `${baseName} ${suffix}`;
    suffix += 1;
  }
  existingNames.add(name.toLowerCase());
  return name;
}

function migrateModels<T extends LegacyModelConfig>(
  models: T[],
  providers: ApiProviderProfile[],
  profilesByCredentials: Map<string, ApiProviderProfile>,
  existingNames: Set<string>
): { models: T[]; changed: boolean } {
  let changed = false;
  const migrated = models.map((model) => {
    let providerId = model.providerId;
    const baseUrl = model.baseUrl?.trim() ?? '';
    const token = model.token ?? '';

    if (baseUrl) {
      const credentialKey = JSON.stringify([baseUrl, token]);
      let profile = providerId
        ? providers.find((candidate) => candidate.id === providerId)
        : profilesByCredentials.get(credentialKey);
      if (!profile) {
        profile = {
          id: providerId || uuidv4(),
          name: providerNameFromUrl(baseUrl, existingNames),
          baseUrl,
          token,
        };
        profilesByCredentials.set(credentialKey, profile);
        providers.push(profile);
      }
      providerId = profile.id;
    }

    if (Object.hasOwn(model, 'baseUrl') || Object.hasOwn(model, 'token') || providerId !== model.providerId) {
      changed = true;
      const rest = Object.fromEntries(
        Object.entries(model).filter(([key]) => key !== 'baseUrl' && key !== 'token')
      );
      return { ...rest, providerId } as T;
    }
    return model;
  });

  return { models: migrated, changed };
}

export const useProviderStore = create<ProviderState>((set, get) => ({
  providers: [],
  isInitialized: false,

  initialize: async () => {
    if (get().isInitialized) return;

    const [savedProviders, savedModels, savedCompletionSettings] = await Promise.all([
      fetchData<ApiProviderProfile[]>('providers'),
      fetchData<LegacyModelConfig[]>('models'),
      fetchData<CompletionSettings>('completionModels'),
    ]);

    const providers = [...(savedProviders || [])];
    const profilesByCredentials = new Map(
      providers.map((provider) => [
        JSON.stringify([provider.baseUrl.trim(), provider.token]),
        provider,
      ])
    );
    const existingNames = new Set(providers.map((provider) => provider.name.toLowerCase()));
    const modelMigration = Array.isArray(savedModels)
      ? migrateModels(savedModels, providers, profilesByCredentials, existingNames)
      : null;
    const completionMigration = savedCompletionSettings?.models
      ? migrateModels(savedCompletionSettings.models as (CompletionModelConfig & LegacyModelConfig)[], providers, profilesByCredentials, existingNames)
      : null;

    if (providers.length !== (savedProviders?.length || 0)) {
      const saved = await saveData('providers', providers);
      if (!saved) throw new Error('Failed to save migrated API provider profiles');
    }
    if (modelMigration?.changed) {
      const saved = await saveData('models', modelMigration.models);
      if (!saved) throw new Error('Failed to save migrated generation models');
    }
    if (completionMigration?.changed && savedCompletionSettings) {
      const saved = await saveData('completionModels', {
        ...savedCompletionSettings,
        models: completionMigration.models,
      });
      if (!saved) throw new Error('Failed to save migrated sentence-completion models');
    }

    set({ providers, isInitialized: true });
  },

  createProvider: (provider) => {
    const created = { ...provider, id: uuidv4() };
    set((state) => {
      const providers = [...state.providers, created];
      void saveData('providers', providers);
      return { providers };
    });
    return created;
  },

  updateProvider: (id, updates) => {
    set((state) => {
      const providers = state.providers.map((provider) =>
        provider.id === id ? { ...provider, ...updates } : provider
      );
      void saveData('providers', providers);
      return { providers };
    });
  },

  deleteProvider: (id) => {
    set((state) => {
      const providers = state.providers.filter((provider) => provider.id !== id);
      void saveData('providers', providers);
      return { providers };
    });
  },
}));

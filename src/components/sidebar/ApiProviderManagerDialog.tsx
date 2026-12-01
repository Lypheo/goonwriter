import { useEffect, useState } from 'react';
import { Modal, Input } from '../ui/common';
import { useCompletionModelStore, useModelStore, useProviderStore } from '../../stores';

interface ApiProviderManagerDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onProviderCreated?: (id: string) => void;
}

const EMPTY_PROVIDER = {
  name: '',
  baseUrl: '',
  token: '',
};

export function ApiProviderManagerDialog({
  isOpen,
  onClose,
  onProviderCreated,
}: ApiProviderManagerDialogProps) {
  const { providers, createProvider, updateProvider, deleteProvider } = useProviderStore();
  const models = useModelStore((state) => state.models);
  const completionModels = useCompletionModelStore((state) => state.models);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [formData, setFormData] = useState(EMPTY_PROVIDER);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedId((currentId) => (
      currentId && providers.some((provider) => provider.id === currentId)
        ? currentId
        : providers[0]?.id ?? null
    ));
    setIsCreating(false);
  }, [isOpen, providers]);

  useEffect(() => {
    if (!isOpen || isCreating) return;
    const selected = providers.find((provider) => provider.id === selectedId);
    setFormData(selected
      ? { name: selected.name, baseUrl: selected.baseUrl, token: selected.token }
      : EMPTY_PROVIDER);
  }, [isOpen, isCreating, providers, selectedId]);

  const startCreating = () => {
    setSelectedId(null);
    setIsCreating(true);
    setFormData(EMPTY_PROVIDER);
  };

  const handleSave = () => {
    if (!formData.name.trim() || !formData.baseUrl.trim()) return;

    if (isCreating) {
      const provider = createProvider({
        name: formData.name.trim(),
        baseUrl: formData.baseUrl.trim(),
        token: formData.token,
      });
      setSelectedId(provider.id);
      setIsCreating(false);
      onProviderCreated?.(provider.id);
      return;
    }

    if (selectedId) {
      updateProvider(selectedId, {
        name: formData.name.trim(),
        baseUrl: formData.baseUrl.trim(),
        token: formData.token,
      });
    }
  };

  const handleDelete = () => {
    if (!selectedId) return;
    const isInUse = models.some((model) => model.providerId === selectedId)
      || completionModels.some((model) => model.providerId === selectedId);
    if (isInUse) return;
    if (!confirm('Delete this API provider?')) return;

    deleteProvider(selectedId);
    setSelectedId(null);
  };

  const isSelectedProviderInUse = !!selectedId && (
    models.some((model) => model.providerId === selectedId)
    || completionModels.some((model) => model.providerId === selectedId)
  );
  const canSave = !!formData.name.trim() && !!formData.baseUrl.trim();

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="API Providers" size="lg">
      <div className="grid grid-cols-[12rem_minmax(0,1fr)] gap-4">
        <div className="space-y-2">
          <button
            type="button"
            onClick={startCreating}
            className="w-full rounded border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
          >
            Add provider
          </button>
          <div className="max-h-72 overflow-y-auto">
            {providers.map((provider) => (
              <button
                key={provider.id}
                type="button"
                onClick={() => {
                  setSelectedId(provider.id);
                  setIsCreating(false);
                }}
                className={`w-full truncate rounded px-2 py-2 text-left text-sm ${
                  selectedId === provider.id && !isCreating
                    ? 'bg-blue-100 text-blue-900'
                    : 'text-gray-700 hover:bg-gray-100'
                }`}
              >
                {provider.name}
              </button>
            ))}
            {providers.length === 0 && (
              <p className="px-2 py-3 text-xs text-gray-500">No providers configured.</p>
            )}
          </div>
        </div>

        <div className="space-y-3">
          <Input
            label="Provider name *"
            value={formData.name}
            onChange={(event) => setFormData((previous) => ({ ...previous, name: event.target.value }))}
            placeholder="OpenRouter"
          />
          <Input
            label="API base URL *"
            value={formData.baseUrl}
            onChange={(event) => setFormData((previous) => ({ ...previous, baseUrl: event.target.value }))}
            placeholder="https://openrouter.ai/api/v1"
          />
          <Input
            label="API key"
            type="password"
            value={formData.token}
            onChange={(event) => setFormData((previous) => ({ ...previous, token: event.target.value }))}
            placeholder="API key"
          />
          <div className="flex items-center justify-between pt-2">
            <button
              type="button"
              onClick={handleDelete}
              disabled={!selectedId || isSelectedProviderInUse}
              title={isSelectedProviderInUse ? 'This provider is assigned to a model' : undefined}
              className="rounded px-3 py-2 text-sm text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Delete
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={!canSave}
              className="rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isCreating ? 'Create provider' : 'Save provider'}
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

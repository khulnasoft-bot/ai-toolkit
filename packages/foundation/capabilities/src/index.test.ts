import { describe, expect, it } from 'vitest';
import {
  createDefaultModelCatalog,
  createModelCatalog,
  getProviderCapabilities,
  listModelsForProvider,
  registerModelDescriptors,
  supportsCapability,
  DEFAULT_MODEL_DESCRIPTORS,
  DEFAULT_PROVIDER_CAPABILITIES,
} from './index';

describe('capabilities', () => {
  it('createModelCatalog registers and lists models', () => {
    const catalog = createModelCatalog([
      {
        id: 'test/model-1',
        provider: 'test',
        capabilities: ['chat'],
        runtimes: ['node'],
        streaming: true,
      },
    ]);
    expect(catalog.get('test/model-1')?.id).toBe('test/model-1');
    expect(catalog.list({ provider: 'test' })).toHaveLength(1);
    expect(catalog.list({ capability: 'chat' })).toHaveLength(1);
  });

  it('registerModelDescriptors adds multiple descriptors', () => {
    const catalog = createModelCatalog();
    registerModelDescriptors(catalog, [
      {
        id: 'a',
        provider: 'p',
        capabilities: ['chat'],
        runtimes: ['node'],
        streaming: true,
      },
      {
        id: 'b',
        provider: 'p',
        capabilities: ['embedding'],
        runtimes: ['node'],
        streaming: false,
      },
    ]);
    expect(catalog.list()).toHaveLength(2);
  });

  it('createDefaultModelCatalog includes known models', () => {
    const catalog = createDefaultModelCatalog();
    expect(catalog.get('openai/gpt-4o')).toBeTruthy();
    expect(catalog.get('anthropic/claude-sonnet-4-5')).toBeTruthy();
    expect(catalog.list({ provider: 'openai' }).length).toBeGreaterThan(0);
  });

  it('getProviderCapabilities returns known profiles', () => {
    expect(getProviderCapabilities('openai')).toContain('chat');
    expect(getProviderCapabilities('openai')).toContain('embedding');
    expect(getProviderCapabilities('unknown')).toBeUndefined();
  });

  it('supportsCapability checks model capabilities', () => {
    const catalog = createDefaultModelCatalog();
    expect(supportsCapability(catalog, 'openai/gpt-4o', 'chat')).toBe(true);
    expect(supportsCapability(catalog, 'openai/gpt-4o', 'embedding')).toBe(
      false,
    );
  });

  it('listModelsForProvider filters by provider', () => {
    const catalog = createDefaultModelCatalog();
    const openaiModels = listModelsForProvider(catalog, 'openai');
    expect(openaiModels.length).toBeGreaterThan(0);
    expect(openaiModels.every(m => m.provider === 'openai')).toBe(true);
  });

  it('DEFAULT_MODEL_DESCRIPTORS is non-empty and well-formed', () => {
    expect(DEFAULT_MODEL_DESCRIPTORS.length).toBeGreaterThan(0);
    for (const d of DEFAULT_MODEL_DESCRIPTORS) {
      expect(d.id).toMatch(/^.+\/.+$/);
      expect(d.provider).toBeTruthy();
      expect(Array.isArray(d.capabilities)).toBe(true);
      expect(Array.isArray(d.runtimes)).toBe(true);
      expect(typeof d.streaming).toBe('boolean');
    }
  });

  it('DEFAULT_PROVIDER_CAPABILITIES covers all providers in descriptors', () => {
    const providersInDescriptors = new Set(
      DEFAULT_MODEL_DESCRIPTORS.map(d => d.provider),
    );
    for (const provider of providersInDescriptors) {
      const profile = DEFAULT_PROVIDER_CAPABILITIES.find(
        p => p.provider === provider,
      );
      expect(profile).toBeTruthy();
      expect(profile?.capabilities.length).toBeGreaterThan(0);
    }
  });
});

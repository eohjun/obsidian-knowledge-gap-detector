const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

function load(entry, obsidian = {}) {
  const { outputFiles } = buildSync({
    entryPoints: [entry], bundle: true, write: false,
    platform: 'node', format: 'cjs', external: ['obsidian'],
  });
  const mod = { exports: {} };
  const resolve = id => id === 'obsidian' ? obsidian : require(id);
  new Function('module', 'require', outputFiles[0].text)(mod, resolve);
  return mod.exports;
}

test('resolve repeated links without rescanning the vault and preserve first basename match', async () => {
  const { ObsidianLinkGraphReader } = load('src/adapters/graph/obsidian-link-graph-reader.ts', { normalizePath: p => p });
  let lookups = 0;
  const files = Array.from({ length: 500 }, (_, i) => ({
    path: i === 499 ? 'other/498.md' : 'notes/' + i + '.md',
    get basename() { lookups++; return String(Math.min(i, 498)); },
  }));
  const reader = new ObsidianLinkGraphReader({
    getMarkdownFiles: () => files,
    cachedRead: async () => '[[498]] [[498|alias]] [[other/498]] [[missing]] [[missing]] [[pic.jpg]]',
  });
  const graph = await reader.buildGraph();
  assert.equal(graph.incomingLinks.get('notes/498.md').size, files.length);
  assert.equal(graph.incomingLinks.size, 1);
  assert.equal(graph.undefinedLinks.get('missing').count, files.length);
  assert.deepEqual(graph.notes.get('notes/0.md').outgoingLinks, ['498', 'other/498', 'missing']);
  assert.ok(lookups === files.length, String(lookups));
});

test('partial saved settings retain selections and fill missing provider defaults', async () => {
  const { default: Plugin } = load('src/main.ts', {
    Plugin: class {}, Modal: class {}, PluginSettingTab: class {},
  });
  const plugin = new Plugin();
  plugin.loadData = async () => ({ ai: { models: { openai: 'gpt-5.4-mini' }, enabled: false } });
  await plugin.loadSettings();
  assert.equal(plugin.settings.ai.models.openai, 'gpt-5.4-mini');
  assert.ok(plugin.settings.ai.models.gemini);
  assert.equal(plugin.settings.ai.enabled, false);
  assert.deepEqual(plugin.settings.ai.apiKeys, {});
});

test('send saved models through shared request builders with provider authentication', async () => {
  const shared = load('node_modules/obsidian-llm-shared/dist/index.js');
  const { DEFAULT_SETTINGS } = load('src/settings/settings.ts');
  let request;
  const { MultiProviderLLMService } = load('src/adapters/llm/multi-provider-llm-service.ts', {
    requestUrl: async options => { request = options; return { json: {} }; },
  });
  for (const [provider, model] of Object.entries(DEFAULT_SETTINGS.ai.models)) {
    request = undefined;
    const service = new MultiProviderLLMService({ provider, model, apiKey: 'fixture' });
    await service.generate('test');
    assert.ok(request.url.startsWith(shared.AI_PROVIDERS[provider].endpoint + '/'));
    const body = JSON.parse(request.body);
    if (provider === 'gemini') {
      assert.equal(request.url, shared.getGeminiGenerateUrl(model, 'fixture'));
      assert.equal(body.contents[0].parts[0].text, 'test');
    } else {
      assert.equal(body.model, model);
      assert.equal(request.headers[provider === 'claude' ? 'x-api-key' : 'Authorization'],
        provider === 'claude' ? 'fixture' : 'Bearer fixture');
    }
  }
});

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
  plugin.loadData = async () => ({ ai: { models: { openai: 'custom id' }, enabled: false } });
  await plugin.loadSettings();
  assert.equal(plugin.settings.ai.models.openai, 'custom id');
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
      assert.equal(request.url, shared.getGeminiGenerateUrl(model));
      assert.equal(body.contents[0].parts[0].text, 'test');
    } else {
      assert.equal(body.model, model);
      assert.equal(request.headers[provider === 'claude' ? 'x-api-key' : 'Authorization'],
        provider === 'claude' ? 'fixture' : 'Bearer fixture');
    }
  }
});

test('migrate only known selections once and preserve Grok effort through restart', async () => {
  let data = { other: 'keep', ai: { provider: 'grok', apiKeys: { grok: 'fixture' },
    models: { openai: 'custom', claude: 'claude-sonnet-4-6', gemini: 'gemini-2.5-pro', grok: 'grok-4-1-fast-non-reasoning' } } };
  let writes = 0, request;
  const { default: Plugin } = load('src/main.ts', {
    Plugin: class {}, Modal: class {}, PluginSettingTab: class {}, normalizePath: p => p,
    requestUrl: async options => {
      request = options;
      return { json: { choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
        usage: { prompt_tokens: 200000, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 9 } } } };
    },
  });
  for (let i = 0; i < 2; i++) {
    const plugin = new Plugin();
    plugin.app = { vault: {} };
    plugin.loadData = async () => structuredClone(data);
    plugin.saveData = async value => { writes++; data = structuredClone(value); };
    await plugin.loadSettings();
    plugin.initializeServices();
    const result = await plugin.llmService.generate('test');
    assert.equal(request.url, 'https://api.grok.com/v1/chat/completions');
    assert.equal(JSON.parse(request.body).reasoning_effort, 'none');
    assert.equal(result.success, false);
    assert.equal(result.content, '');
    assert.equal(result.usage.completionTokens, 10);
    assert.equal(result.usage.cost, 0.50005);
  }
  assert.equal(writes, 1);
  assert.equal(data.other, 'keep');
  assert.deepEqual(data.ai.models, { openai: 'custom', claude: 'claude-sonnet-5-5', gemini: 'gemini-helium', grok: 'grok-4.3' });
});

test('key tests and completions use the same authentication headers', async () => {
  let request;
  const { MultiProviderLLMService } = load('src/adapters/llm/multi-provider-llm-service.ts', {
    requestUrl: async options => {
      request = options;
      return { json: { data: [], models: [], candidates: [{ finishReason: 'STOP',
        content: { parts: [{ thought: true, text: 'hidden' }, { text: 'ok' }] } }] } };
    },
  });
  const service = new MultiProviderLLMService({ provider: 'gemini', apiKey: 'fixture', model: 'gemini-helium' });
  for (const provider of ['claude', 'gemini']) {
    assert.equal(await service.testApiKey(provider, 'fixture'), true);
    assert.doesNotMatch(request.url, /fixture/);
    if (provider === 'claude') assert.equal(request.headers['anthropic-version'], '2026-10-21');
    else assert.equal(request.headers['x-goog-api-key'], 'fixture');
  }
  assert.equal((await service.generate('test')).content, 'ok');
  assert.equal(request.headers['x-goog-api-key'], 'fixture');
});

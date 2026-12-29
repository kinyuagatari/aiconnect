import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { toolError } from './toolError.ts';
import type { ToolCallOptions, ToolDefinition, ToolSource } from './types.ts';
import { registerWebMcpTools } from './webMcp.ts';

interface RegisteredTool {
  name: string;
  execute: (input: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<object>;
}

// A registry that follows the drafts: a taken name rejects, and aborting the signal unregisters the tool.
function fakeRegistry(...taken: string[]) {
  const tools = new Map<string, RegisteredTool>();
  return {
    tools,
    async registerTool(tool: RegisteredTool, { signal }: { signal: AbortSignal }) {
      signal.throwIfAborted();
      if (taken.includes(tool.name) || tools.has(tool.name)) {
        throw new DOMException(`${tool.name} is taken`, 'InvalidStateError');
      }
      tools.set(tool.name, tool);
      signal.addEventListener('abort', () => tools.delete(tool.name));
    },
  };
}

const GLOBALS = ['window', 'document', 'navigator'] as const;
const before = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);

function browserWith(globals: Partial<Record<(typeof GLOBALS)[number], object>>) {
  for (const name of GLOBALS) {
    Object.defineProperty(globalThis, name, { value: globals[name], configurable: true, writable: true });
  }
}

afterEach(() => {
  for (const [name, descriptor] of before) {
    if (descriptor) {
      Object.defineProperty(globalThis, name, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, name);
    }
  }
});

const inputSchema = { type: 'object', properties: { q: { type: 'string' } } };
const SEARCH: ToolDefinition = {
  name: 'search',
  title: 'Search the books',
  description: 'Finds books',
  annotations: { readOnlyHint: true },
  inputSchema,
};
const ORDER: ToolDefinition = { name: 'order', description: 'Orders a book', inputSchema };

function bookshop(callTool: ToolSource['callTool'] = async (name, args) => `${name}:${JSON.stringify(args)}`) {
  const source = {
    listed: 0,
    listTools: async () => {
      source.listed += 1;
      return [SEARCH, ORDER];
    },
    callTool,
  };
  return source;
}

const described = (tool: RegisteredTool | undefined) => {
  const { execute, ...rest } = tool!;
  assert.equal(typeof execute, 'function');
  return rest;
};

test('window.toolManager comes first and gets the shape of the current draft', async () => {
  const toolManager = fakeRegistry();
  const modelContext = fakeRegistry();
  browserWith({ window: { toolManager }, document: { modelContext } });
  registerWebMcpTools(bookshop());
  await setImmediate();
  assert.equal(modelContext.tools.size, 0);
  const outputSchema = {
    type: 'object',
    properties: { content: { type: 'array', items: { type: 'object' } }, isError: { type: 'boolean' } },
    required: ['content'],
  };
  assert.deepEqual(described(toolManager.tools.get('search')), {
    name: 'search',
    naturalLanguageProperties: {
      title: 'Search the books', description: 'Finds books', inputSchema, outputSchema,
      annotations: { effectHint: 'none' },
    },
  });
  assert.deepEqual(described(toolManager.tools.get('order')), {
    name: 'order', naturalLanguageProperties: { description: 'Orders a book', inputSchema, outputSchema },
  });
});

test('document.modelContext, then navigator.modelContext, get the shape of the older drafts', async () => {
  const onDocument = fakeRegistry();
  const onNavigator = fakeRegistry();
  browserWith({ window: {}, document: { modelContext: onDocument }, navigator: { modelContext: onNavigator } });
  registerWebMcpTools(bookshop());
  await setImmediate();
  assert.equal(onNavigator.tools.size, 0);
  assert.deepEqual(described(onDocument.tools.get('search')), SEARCH);
  assert.deepEqual(described(onDocument.tools.get('order')), ORDER);

  // A modelContext left for reading alone registers nothing, so the search goes on.
  browserWith({ document: { modelContext: { getTools() {} } }, navigator: { modelContext: onNavigator } });
  registerWebMcpTools(bookshop());
  await setImmediate();
  assert.deepEqual([...onNavigator.tools.keys()], ['search', 'order']);
});

test('a browser without WebMCP, and a server without a page, list no tool and raise nothing', async () => {
  for (const globals of [{ window: {}, document: {}, navigator: {} }, {}]) {
    browserWith(globals);
    const source = bookshop();
    registerWebMcpTools(source)();
    await setImmediate();
    assert.equal(source.listed, 0);
  }
});

test('a call runs the source\'s tool with its arguments and signal, and answers as an MCP result', async () => {
  const toolManager = fakeRegistry();
  browserWith({ window: { toolManager } });
  const signals: (AbortSignal | undefined)[] = [];
  registerWebMcpTools(bookshop(async (name, args, options?: ToolCallOptions) => {
    signals.push(options?.signal);
    return name === 'search'
      ? `found ${String(args.q)}`
      : [
        { type: 'text', text: 'Ordered' },
        { type: 'image', url: 'data:image/png;base64,AAAA' },
        { type: 'image', url: 'https://shop.example/cover.png' },
      ];
  }));
  await setImmediate();
  const { signal } = new AbortController();
  assert.deepEqual(await toolManager.tools.get('search')!.execute({ q: 'calm' }, { signal }),
    { content: [{ type: 'text', text: 'found calm' }] });
  assert.deepEqual(await toolManager.tools.get('order')!.execute({}), {
    content: [
      { type: 'text', text: 'Ordered' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'resource_link', name: 'image', uri: 'https://shop.example/cover.png' },
    ],
  });
  assert.deepEqual(signals.map((received) => received?.aborted), [false, false]);
});

test('a call that throws rejects, and a tool error the source answers is marked as one', async () => {
  const toolManager = fakeRegistry();
  browserWith({ window: { toolManager } });
  registerWebMcpTools(bookshop(async (name) => {
    if (name === 'order') {
      throw new Error('The shop is closed');
    }
    return toolError('no such shelf');
  }));
  await setImmediate();
  await assert.rejects(toolManager.tools.get('order')!.execute({}), /The shop is closed/);
  assert.deepEqual(await toolManager.tools.get('search')!.execute({}),
    { content: [{ type: 'text', text: 'Tool error: no such shelf' }], isError: true });
});

test('the returned function unregisters every tool it registered and no other', async () => {
  const toolManager = fakeRegistry();
  browserWith({ window: { toolManager } });
  await toolManager.registerTool({ name: 'other', execute: async () => ({}) }, new AbortController());
  const unregister = registerWebMcpTools(bookshop());
  await setImmediate();
  assert.deepEqual([...toolManager.tools.keys()], ['other', 'search', 'order']);
  unregister();
  assert.deepEqual([...toolManager.tools.keys()], ['other']);
});

test('unregistering before the tools are listed registers none, and a later registration works', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const toolManager = fakeRegistry();
  browserWith({ window: { toolManager } });
  registerWebMcpTools(bookshop())();
  await setImmediate();
  assert.equal(toolManager.tools.size, 0);
  registerWebMcpTools(bookshop());
  await setImmediate();
  assert.equal(toolManager.tools.size, 2);
  assert.equal(warn.mock.callCount(), 0);
});

test('a refused tool leaves the others registered, and tools that cannot be listed are reported', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const toolManager = fakeRegistry('search');
  browserWith({ window: { toolManager } });
  registerWebMcpTools(bookshop());
  await setImmediate();
  assert.deepEqual([...toolManager.tools.keys()], ['order']);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /did not register the tool search/);

  registerWebMcpTools({ ...bookshop(), listTools: async () => { throw new Error('offline'); } });
  await setImmediate();
  assert.match(String(warn.mock.calls[1]!.arguments[0]), /could not be listed/);
});

test('a call asks the source for the images of its result', async () => {
  const toolManager = fakeRegistry();
  browserWith({ window: { toolManager } });
  registerWebMcpTools(bookshop(async (_name, _args, options) => (
    options?.images ? [{ type: 'image', url: 'data:image/png;base64,AAAA' }] : 'An image, not included'
  )));
  await setImmediate();
  assert.deepEqual(await toolManager.tools.get('search')!.execute({}),
    { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
});

test('a tool with no description registers with its title, or its name, in place of it', async () => {
  const titled: ToolDefinition = { ...SEARCH, description: '' };
  const named: ToolDefinition = { ...ORDER, description: '' };
  const source = { ...bookshop(), listTools: async () => [titled, named] };
  const toolManager = fakeRegistry();
  browserWith({ window: { toolManager } });
  registerWebMcpTools(source);
  const modelContext = fakeRegistry();
  browserWith({ document: { modelContext } });
  registerWebMcpTools(source);
  await setImmediate();
  const current = (name: string) => (
    described(toolManager.tools.get(name)) as { naturalLanguageProperties?: { description: string } }
  ).naturalLanguageProperties?.description;
  const older = (name: string) => (described(modelContext.tools.get(name)) as { description?: string }).description;
  assert.deepEqual([current('search'), current('order')], ['Search the books', 'order']);
  assert.deepEqual([older('search'), older('order')], ['Search the books', 'order']);
});

test('a browser that knows no signal unregisters each tool by its name, once', async () => {
  const tools = new Set(['other']);
  const removed: string[] = [];
  const modelContext = {
    registerTool: (tool: RegisteredTool) => void tools.add(tool.name),
    unregisterTool: (name: string) => {
      removed.push(name);
      tools.delete(name);
    },
  };
  browserWith({ navigator: { modelContext } });
  const unregister = registerWebMcpTools(bookshop());
  await setImmediate();
  assert.deepEqual([...tools], ['other', 'search', 'order']);
  unregister();
  unregister();
  assert.deepEqual([...tools], ['other']);
  assert.deepEqual(removed, ['search', 'order']);
});

test('a browser that knows both ways, and refuses a name it lost, unregisters with no error', async () => {
  const registry = fakeRegistry();
  const unregisterTool = (name: string) => {
    if (!registry.tools.delete(name)) {
      throw new DOMException(`${name} is not registered`, 'InvalidStateError');
    }
  };
  browserWith({ navigator: { modelContext: { ...registry, unregisterTool } } });
  const unregister = registerWebMcpTools(bookshop());
  await setImmediate();
  assert.equal(registry.tools.size, 2);
  unregister();
  assert.equal(registry.tools.size, 0);
});

test('the signal of a call aborts when the agent cancels it, and when the tools are unregistered', async () => {
  const toolManager = fakeRegistry();
  browserWith({ window: { toolManager } });
  const signals = new Map<string, AbortSignal | undefined>();
  const unregister = registerWebMcpTools(bookshop(async (name, _args, options) => {
    signals.set(name, options?.signal);
    return 'Done';
  }));
  await setImmediate();
  const agent = new AbortController();
  await toolManager.tools.get('search')!.execute({}, { signal: agent.signal });
  await toolManager.tools.get('order')!.execute({});
  const stopped = () => ['search', 'order'].map((name) => signals.get(name)?.aborted);
  assert.deepEqual(stopped(), [false, false]);
  agent.abort();
  assert.deepEqual(stopped(), [true, false]);
  unregister();
  assert.deepEqual(stopped(), [true, true]);
});

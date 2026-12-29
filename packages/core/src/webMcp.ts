// The site's tools, registered with the browser through WebMCP (https://webmachinelearning.github.io/webmcp/), so that
// the browser's own agent calls the tools the chat calls. WebMCP is a draft whose entry point moved twice: a page
// registers on `window.toolManager` since 14 December 2026, and did so on `document.modelContext`, then before that on
// `navigator.modelContext`, in the versions of Chrome that shipped earlier drafts. A browser with none of the three
// gets no registration, no error and no request for the tools.

import { inlineData } from './chatContent.ts';
import { eitherSignal } from './eitherSignal.ts';
import { isToolError } from './toolError.ts';
import type { ToolDefinition, ToolResultPart, ToolSource } from './types.ts';

interface ToolRegistry {
  registerTool(tool: object, options: { signal: AbortSignal }): Promise<void> | void;
  // Only in the first versions of the API, whose `registerTool` knew no signal.
  unregisterTool?(name: string): void;
}

interface Browser {
  registry: ToolRegistry;
  // How this draft wants a tool described.
  describe: (tool: ToolDefinition) => object;
}

type Execute = (input: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<object>;

// Every result has the shape of an MCP tool result, which `toolManager` asks each tool to declare.
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { content: { type: 'array', items: { type: 'object' } }, isError: { type: 'boolean' } },
  required: ['content'],
};

// The browser refuses a tool with an empty description, which McpToolSource gives a tool whose server wrote none.
const descriptionOf = ({ description, title, name }: ToolDefinition): string => description || title || name;

function currentShape(tool: ToolDefinition): object {
  const { title, inputSchema, annotations } = tool;
  return {
    naturalLanguageProperties: {
      ...(title ? { title } : {}),
      description: descriptionOf(tool),
      inputSchema,
      outputSchema: OUTPUT_SCHEMA,
      ...(annotations?.readOnlyHint === true ? { annotations: { effectHint: 'none' } } : {}),
    },
  };
}

function olderShape(tool: ToolDefinition): object {
  const { title, inputSchema, annotations } = tool;
  return {
    ...(title ? { title } : {}),
    description: descriptionOf(tool),
    inputSchema,
    ...(annotations?.readOnlyHint === true ? { annotations: { readOnlyHint: true } } : {}),
  };
}

// `document.modelContext` may stay in a browser without `registerTool`, so the method decides and not the object.
function registryOf(owner: unknown, key: string): ToolRegistry | null {
  const found = (owner as Record<string, Partial<ToolRegistry> | undefined> | undefined)?.[key];
  return typeof found?.registerTool === 'function' ? found as ToolRegistry : null;
}

function webMcpOf({ window, document, navigator }: typeof globalThis): Browser | null {
  const current = registryOf(window, 'toolManager');
  if (current) {
    return { registry: current, describe: currentShape };
  }
  const older = registryOf(document, 'modelContext') ?? registryOf(navigator, 'modelContext');
  return older && { registry: older, describe: olderShape };
}

// Takes the tool away by its name when the registration ends, in a browser that would keep it past the signal.
function unregisterByName(registry: ToolRegistry, name: string, signal: AbortSignal): void {
  const unregister = () => {
    try {
      registry.unregisterTool?.(name);
    } catch {
      // A browser that knows both ways already took the tool away with the signal, and refuses a name it lost.
    }
  };
  if (signal.aborted) {
    unregister();
  } else {
    signal.addEventListener('abort', unregister, { once: true });
  }
}

function contentBlock(part: ToolResultPart): object {
  if (part.type === 'text') {
    return { type: 'text', text: part.text };
  }
  const image = inlineData(part.url);
  // MCP holds an image as base64 only, so an image at an address goes as a link to it.
  return image
    ? { type: 'image', data: image.data, mimeType: image.mediaType }
    : { type: 'resource_link', name: 'image', uri: part.url };
}

function mcpResult(result: string | ToolResultPart[]): object {
  if (typeof result !== 'string') {
    return { content: result.map(contentBlock) };
  }
  return { content: [{ type: 'text', text: result }], ...(isToolError(result) ? { isError: true } : {}) };
}

// Registers each tool of the source with the browser's agent, and returns the function that unregisters them, which
// may be called before the source has listed its tools. A tool the browser refuses, as one whose name another script
// of the page took, is reported in the console and leaves the others registered. A call that throws rejects, and the
// browser tells its agent that the tool failed. Unregistering also stops the calls still running, which the browser
// leaves running on its own.
export function registerWebMcpTools(source: ToolSource): () => void {
  const browser = webMcpOf(globalThis);
  if (!browser) {
    return () => {};
  }
  const { registry, describe } = browser;
  const registration = new AbortController();

  const register = async (tool: ToolDefinition) => {
    // Without `images`, McpToolSource answers with a description of each image in place of the image.
    const execute: Execute = async (input, options) => (
      mcpResult(await source.callTool(tool.name, input, {
        images: true, signal: eitherSignal(options?.signal, registration.signal),
      }))
    );
    try {
      await registry.registerTool({ name: tool.name, ...describe(tool), execute }, { signal: registration.signal });
      unregisterByName(registry, tool.name, registration.signal);
    } catch (error) {
      if (!registration.signal.aborted) {
        console.warn(`AI Connect: the browser did not register the tool ${tool.name} through WebMCP.`, error);
      }
    }
  };

  const registerAll = async () => {
    const tools = await source.listTools({ signal: registration.signal });
    if (!registration.signal.aborted) {
      await Promise.all(tools.map(register));
    }
  };
  registerAll().catch((error: unknown) => {
    if (!registration.signal.aborted) {
      console.warn('AI Connect: the tools could not be listed, so WebMCP has none of them.', error);
    }
  });

  return () => registration.abort();
}

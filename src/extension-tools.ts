import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { existsSync, readdirSync, statSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { RTClient } from './rt-client.js';

// Extension tools: tools for RT extensions, loaded at startup from the
// directory named by RT_EXTENSION_TOOLS, without changing this server.
//
// The directory holds one file per RT extension, named like the extension's
// distribution: RT-Extension-<Name>.js, for example RT-Extension-Example.js
// for RT-Extension-Example. Each is a
// CommonJS module exporting
//
//   {
//     tools: [{ name, description, inputSchema, annotations, handler }, ...],
//     instructions: '...',   // optional, added after the server's own
//   }
//
// where every tool name is RTX_<Name>_<tool> for the file's own <Name>
// ("RTX" for "RT extension", short to leave room under the 64-character
// limit), and handler(args, rt) returns the result (or a promise of it). rt
// is the server's RTClient: rt.rest(method, path, params, body) calls RT's
// REST 2.0 API with the same URL and token as the built-in tools and throws
// on an error the same way. The result is sent as JSON, and a thrown error is
// reported as an error result, exactly as for built-in tools.
//
// <Name> may contain dashes, as distribution names do
// (RT-Extension-Example-Extra gives RTX_Example-Extra_<tool>), but
// never an underscore, so the first underscore after "RTX_" always ends it:
// a tool's extension is read straight from its name.
//
// Files whose names don't fit the pattern are ignored. Tools whose names
// aren't their own file's, aren't valid tool names, are defined twice or
// would replace a built-in tool are skipped and reported on stderr, as is a
// file that fails to load. Loading a file runs its code, so the directory
// must be one you control.

export type ExtensionHandler = (args: Record<string, unknown>, rt: RTClient) => unknown;

export interface ExtensionTool extends Tool {
  handler: ExtensionHandler;
}

export interface ExtensionTools {
  tools: ExtensionTool[];
  instructions: string[];
}

// A distribution name with an underscore can't be told apart in a tool
// name, so such files aren't loaded.
const FILE = /^RT-Extension-([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\.js$/;
// RTX_<Name>_<tool>: <Name> is everything up to the first underscore.
const TOOL = /^RTX_([A-Za-z0-9-]+)_(.+)$/;
// The MCP specification allows A-Z a-z 0-9 _ - . and up to 128 characters;
// clients are stricter (Claude: ^[a-zA-Z0-9_-]{1,64}$, no dots), so tool
// names are held to what every client accepts.
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function loadExtensionTools(
  dir: string | undefined,
  builtIn: ReadonlySet<string>,
  warn: (message: string) => void = (m) => process.stderr.write(`mcp-server-rt: ${m}\n`),
): ExtensionTools {
  const found: ExtensionTools = { tools: [], instructions: [] };
  if (!dir) return found;
  const root = path.resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    warn(`RT_EXTENSION_TOOLS: ${root} is not a directory; no extension tools loaded`);
    return found;
  }

  const load = createRequire(path.join(root, 'index.js'));
  const names = new Set<string>();
  for (const file of readdirSync(root).sort()) {
    const extension = FILE.exec(file)?.[1];
    if (extension === undefined) continue;

    let mod: { tools?: unknown; instructions?: unknown };
    try {
      mod = load(path.join(root, file));
    } catch (err) {
      warn(`${file}: not loaded: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    for (const candidate of Array.isArray(mod.tools) ? mod.tools : []) {
      const t = candidate as Partial<ExtensionTool>;
      const name = typeof t?.name === 'string' ? t.name : String(t?.name);
      if (TOOL.exec(name)?.[1] !== extension || !TOOL_NAME.test(name)) {
        warn(`${file}: tool ${name} skipped: its name must be RTX_${extension}_<tool> (letters, digits, _ and -, at most 64)`);
      } else if (builtIn.has(name)) {
        warn(`${file}: tool ${name} skipped: the server has a tool of that name`);
      } else if (names.has(name)) {
        warn(`${file}: tool ${name} skipped: defined twice`);
      } else if (typeof t.handler !== 'function' || typeof t.inputSchema !== 'object' || t.inputSchema === null) {
        warn(`${file}: tool ${name} skipped: it needs a handler and an inputSchema`);
      } else {
        names.add(name);
        found.tools.push(t as ExtensionTool);
      }
    }
    if (typeof mod.instructions === 'string' && mod.instructions.trim() !== '') {
      found.instructions.push(mod.instructions.trim());
    }
  }
  return found;
}

// An extension tool as tools/list describes it: everything but the handler.
export function describeTool({ handler: _handler, ...tool }: ExtensionTool): Tool {
  return tool;
}

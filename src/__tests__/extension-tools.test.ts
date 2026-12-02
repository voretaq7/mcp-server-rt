import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describeTool, loadExtensionTools } from '../extension-tools.js';
import { RTClient } from '../rt-client.js';
import { TOOLS } from '../tools.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function mockResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: () => Promise.resolve(body),
  });
}

// A tool file's source: CommonJS, as an extension would ship it.
function toolFile(tools: string, instructions?: string): string {
  return `module.exports = { tools: [${tools}]${instructions === undefined ? '' : `, instructions: ${JSON.stringify(instructions)}`} };\n`;
}
function tool(name: string, body = 'return { ok: true }'): string {
  return `{ name: ${JSON.stringify(name)}, description: 'd', inputSchema: { type: 'object', properties: {} }, ` +
    `annotations: { readOnlyHint: true }, handler: (args, rt) => { ${body} } }`;
}

const BUILT_IN = new Set(TOOLS.map((t) => t.name));

describe('extension tools', () => {
  let dir: string;
  let warnings: string[];
  const warn = (m: string) => warnings.push(m);
  const write = (file: string, source: string) => writeFileSync(path.join(dir, file), source);
  const load = () => loadExtensionTools(dir, BUILT_IN, warn);

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'rt-extension-tools-'));
    warnings = [];
    mockFetch.mockReset();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('loads nothing, quietly, when RT_EXTENSION_TOOLS is not set', () => {
    expect(loadExtensionTools(undefined, BUILT_IN, warn)).toEqual({ tools: [], instructions: [] });
    expect(loadExtensionTools('', BUILT_IN, warn)).toEqual({ tools: [], instructions: [] });
    expect(warnings).toEqual([]);
  });

  it('warns about a directory that does not exist', () => {
    const missing = path.join(dir, 'nope');
    expect(loadExtensionTools(missing, BUILT_IN, warn).tools).toEqual([]);
    expect(warnings).toEqual([`RT_EXTENSION_TOOLS: ${missing} is not a directory; no extension tools loaded`]);
  });

  it('loads each RT-Extension-<Name>.js, in file name order, with its instructions', () => {
    write('RT-Extension-Example.js', toolFile(
      `${tool('RTX_Example_list_reports')}, ${tool('RTX_Example_get_report')}`, 'REPORTS: use the list first.'));
    write('RT-Extension-AnotherTest.js', toolFile(tool('RTX_AnotherTest_find')));
    const found = load();
    expect(found.tools.map((t) => t.name)).toEqual([
      'RTX_AnotherTest_find', 'RTX_Example_list_reports', 'RTX_Example_get_report',
    ]);
    expect(found.instructions).toEqual(['REPORTS: use the list first.']);
    expect(warnings).toEqual([]);
  });

  it('ignores files that are not RT-Extension-<Name>.js', () => {
    write('README.md', '# notes');
    write('helper.js', 'throw new Error("must not be loaded")');
    write('extension-WorkingTest.js', 'throw new Error("must not be loaded")');   // the old convention
    write('rt-extension-workingtest.js', 'throw new Error("must not be loaded")');
    write('RT-Extension-.js', 'throw new Error("must not be loaded")');
    write('RT-Extension-WorkingTest.json', '{}');
    expect(load().tools).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('skips tools without their own file\'s prefix, or with names MCP clients refuse', () => {
    write('RT-Extension-WorkingTest.js', toolFile([
      tool('RTX_AnotherTest_steal'), tool('get_report'), tool('RTX_WorkingTest_has space'),
      tool(`RTX_WorkingTest_${'x'.repeat(60)}`), tool('RTX_WorkingTest_ok'),
    ].join(', ')));
    expect(load().tools.map((t) => t.name)).toEqual(['RTX_WorkingTest_ok']);
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toBe('RT-Extension-WorkingTest.js: tool RTX_AnotherTest_steal skipped: its name must be RTX_WorkingTest_<tool> (letters, digits, _ and -, at most 64)');
  });

  it('never replaces a built-in tool', () => {
    const builtIn = new Set([...BUILT_IN, 'RTX_WorkingTest_search_tickets']);
    write('RT-Extension-WorkingTest.js', toolFile(tool('RTX_WorkingTest_search_tickets')));
    expect(loadExtensionTools(dir, builtIn, warn).tools).toEqual([]);
    expect(warnings).toEqual(['RT-Extension-WorkingTest.js: tool RTX_WorkingTest_search_tickets skipped: the server has a tool of that name']);
  });

  it('skips a tool defined twice, and one without a handler or input schema', () => {
    write('RT-Extension-WorkingTest.js', toolFile([
      tool('RTX_WorkingTest_a'), tool('RTX_WorkingTest_a'),
      `{ name: 'RTX_WorkingTest_nohandler', inputSchema: { type: 'object' } }`,
      `{ name: 'RTX_WorkingTest_noschema', handler: () => 1 }`,
    ].join(', ')));
    expect(load().tools.map((t) => t.name)).toEqual(['RTX_WorkingTest_a']);
    expect(warnings).toEqual([
      'RT-Extension-WorkingTest.js: tool RTX_WorkingTest_a skipped: defined twice',
      'RT-Extension-WorkingTest.js: tool RTX_WorkingTest_nohandler skipped: it needs a handler and an inputSchema',
      'RT-Extension-WorkingTest.js: tool RTX_WorkingTest_noschema skipped: it needs a handler and an inputSchema',
    ]);
  });

  it('reports a file that fails to load and carries on with the others', () => {
    write('RT-Extension-BrokenTest.js', 'this is not javascript (');
    write('RT-Extension-WorkingTest.js', toolFile(tool('RTX_WorkingTest_ok')));
    expect(load().tools.map((t) => t.name)).toEqual(['RTX_WorkingTest_ok']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^RT-Extension-BrokenTest\.js: not loaded: /);
  });

  it('takes distribution names with dashes; a tool\'s extension is the part before the first underscore', () => {
    write('RT-Extension-WorkingTest.js', toolFile([
      tool('RTX_WorkingTest_find'), tool('RTX_WorkingTest-Extra_steal'), tool('RTX_WorkingTest_Extra-part_x'),
    ].join(', ')));
    write('RT-Extension-WorkingTest-Extra.js', toolFile(tool('RTX_WorkingTest-Extra_run')));
    // File name order: '-' sorts before '.', so WorkingTest-Extra loads first.
    expect(load().tools.map((t) => t.name)).toEqual(['RTX_WorkingTest-Extra_run', 'RTX_WorkingTest_find', 'RTX_WorkingTest_Extra-part_x']);
    expect(warnings).toEqual([
      'RT-Extension-WorkingTest.js: tool RTX_WorkingTest-Extra_steal skipped: its name must be RTX_WorkingTest_<tool> (letters, digits, _ and -, at most 64)',
    ]);
  });

  it('ignores a distribution name with an underscore (no separator left to find)', () => {
    write('RT-Extension-Has_Underscore.js', 'throw new Error("must not be loaded")');
    expect(load().tools).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('holds names to what clients accept: no dots (valid in MCP, refused by Claude), no bare prefix', () => {
    write('RT-Extension-WorkingTest.js', toolFile([
      tool('RTX_WorkingTest_get.report'), tool('RTX_WorkingTest_'), tool('RTX_WorkingTest_get_report'),
    ].join(', ')));
    expect(load().tools.map((t) => t.name)).toEqual(['RTX_WorkingTest_get_report']);
    expect(warnings).toHaveLength(2);
  });

  it('describes a tool for tools/list without its handler', () => {
    write('RT-Extension-WorkingTest.js', toolFile(tool('RTX_WorkingTest_ok')));
    const [t] = load().tools;
    expect(describeTool(t)).toEqual({
      name: 'RTX_WorkingTest_ok', description: 'd',
      inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
    });
  });

  it('gives a handler the server\'s RT client: same URL, token and error handling', async () => {
    write('RT-Extension-WorkingTest.js', toolFile(tool('RTX_WorkingTest_get',
      `return rt.rest('GET', 'example/report/' + encodeURIComponent(args.name), { Start: args.start, End: undefined })`)));
    const [t] = load().tools;
    const rt = new RTClient('http://rt.example.com/', 'test-token');

    mockFetch.mockReturnValueOnce(mockResponse({ rows: ['2026-01'] }));
    await expect(t.handler({ name: 'monthly totals', start: '2026-01-01' }, rt)).resolves.toEqual({ rows: ['2026-01'] });
    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://rt.example.com/REST/2.0/example/report/monthly%20totals?Start=2026-01-01');
    expect(options.method).toBe('GET');
    expect((options.headers as Record<string, string>).Authorization).toBe('token test-token');

    mockFetch.mockReturnValueOnce(mockResponse({ message: 'Unknown report: nope' }, 404));
    await expect(t.handler({ name: 'nope' }, rt)).rejects.toThrow('example/report/nope failed: 404 Unknown report: nope');
  });
});

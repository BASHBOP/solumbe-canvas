// What this package expects of solumbe, declared once.
//
// solumbe ships JSDoc-typed JavaScript and no `.d.ts`. From a linked checkout
// TypeScript read those types directly; from `node_modules` it will not descend
// into a JS dependency unless told to, and telling it to (`maxNodeModuleJsDepth`)
// drags solumbe's own internals into our diagnostics — gating this build on a
// dependency's private types, which is not our business to check.
//
// So the expectation is declared here instead, and it is deliberately narrow:
// only the functions `src/adapters/solumbe.js` actually calls. Returns are `any`
// because we do not own those shapes and pretending otherwise would be a
// fiction the compiler then enforces.
//
// This file is the STATIC half of the contract. tests/solumbe-contract.test.js is
// the runtime half: this says what we expect, the test proves what is actually
// there. Neither is sufficient alone — a `.d.ts` cannot notice that solumbe
// stopped filling `.data`, and a test cannot type the call site.

declare module "@bashbop/solumbe/src/lib/impact.js" {
  export function generateImpact(query: string, options?: Record<string, any>): { data: any };
  export function weightedQueryTerms(request: string): Map<string, number>;
}

declare module "@bashbop/solumbe/src/lib/ax.js" {
  export function generateAxScore(query: string, options?: Record<string, any>): any;
}

declare module "@bashbop/solumbe/src/lib/model-route.js" {
  export function signalsFrom(impact: any, ax: any): any;
  export function generateRoute(request: string, options?: Record<string, any>): Promise<any>;
}

declare module "@bashbop/solumbe/src/lib/mcp.js" {
  export const tools: any[];
}

declare module "@bashbop/solumbe/src/lib/context-engine.js" {
  export function generateContextPack(query: string, options?: Record<string, any>): { data: any };
}

declare module "@bashbop/solumbe/src/lib/code-map.js" {
  export function generateCodeMapFromSources(
    repo: string,
    sources: { path: string; text: string }[],
    options: { maxSymbols: number },
  ): { files: { path: string; isVendor: boolean; imports: string[]; exports: string[]; symbols: { type: string; name: string; line: number }[] }[] };
}
declare module "@bashbop/solumbe/src/lib/dependency-graph.js" {
  export function buildDependencyGraph(files: { path: string }[]): { importersByPath: Map<string, Map<string, string>> };
}

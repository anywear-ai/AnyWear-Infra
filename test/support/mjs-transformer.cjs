// Jest runs the CDK app as CommonJS. The stage contract at `lib/contracts.mjs` is
// plain ESM, so this test-only transformer compiles the imported `.mjs` files to
// CommonJS with the repository's own TypeScript. It changes no source byte;
// production consumers load the ESM files directly (Node 24) and the Node contract
// tests import them as ESM.
//
// Issue #436 rewind: `test/infra.test.ts` also feeds the app-synthesized agent
// template to the `deploy-agent` read-back in `scripts/lib/agent-deploy.mjs`, whose
// module graph resolves module-relative paths with `import.meta.dirname` and
// `import.meta.url`. CommonJS has no `import.meta`, so the two expressions are
// rewritten to their CJS equivalents before compilation.
'use strict';

const ts = require('typescript');

const rewriteImportMeta = sourceText => sourceText
  .replace(/\bimport\.meta\.dirname\b/g, '__dirname')
  .replace(/\bimport\.meta\.url\b/g, "require('node:url').pathToFileURL(__filename).href");

module.exports = {
  process(sourceText, sourcePath) {
    const { outputText } = ts.transpileModule(rewriteImportMeta(sourceText), {
      fileName: sourcePath.replace(/\.mjs$/, '.js'),
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    return { code: outputText };
  },
};

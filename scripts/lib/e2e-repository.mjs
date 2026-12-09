// The AnyWear-E2E repository identity (#416).
//
// It lives here rather than in `scripts/e2e-dispatch.mjs` because two entries now
// import each other's definitions: `e2e-admission.mjs` imports `E2E_REPOSITORY`
// from `e2e-dispatch.mjs`, and `e2e-dispatch.mjs` imports `E2E_FULL_RUN_NAME_PREFIX`
// from `e2e-admission.mjs` so the run-name grammar has one definition. In an ESM
// cycle the module whose body runs second reads the other's `const` bindings before
// their initialization and throws `Cannot access ... before initialization`, and the
// failure depends on which entry is the process's root — both are roots in the
// `mutate.yml` jobs. Defining the repository identity in this leaf module, which
// depends on neither entry, lets `e2e-dispatch.mjs` re-export it to
// `e2e-admission.mjs` and still initialize it before either entry body runs. It
// remains one definition: the re-export is not a second one.
export const E2E_REPOSITORY = 'anywear-ai/AnyWear-E2E';

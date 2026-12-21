/**
 * Node-name masking, ported verbatim from KeepitWebApp
 * (`app/src/helpers/encode.helper.ts`), which is the source of truth.
 *
 * Container paths sent in an `srestore` job store folder names in masked form:
 * a literal `-` is doubled, `/` becomes `-s` and `:` becomes `-c`. Keep the two
 * implementations byte-identical — a divergence silently restores the wrong path.
 */

export const maskNodeName = (value: string) =>
    String(value).replace(/-/g, '--').replace(/\//g, '-s').replace(/:/g, '-c');

export const unMaskNodeName = (value: string) =>
    String(value)
        .split('--')
        .map(part => part.replace(/-s/g, '/').replace(/-c/g, ':'))
        .join('-');

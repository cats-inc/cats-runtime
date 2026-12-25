#!/usr/bin/env node

// Projects Claude Code's own account model catalog (`<config dir>/cache/model-catalog/<ids>-cc.json`,
// written by the signed-in CLI) to the public model fields a catalog refresh compares. Starts no
// CLI and opens no credential or settings file. First seen on 2.1.358.
//
//   node project-claude-model-catalog.mjs --cache <file> [--observed-on YYYY-MM-DD] [--cli-version x.y.z] [--output <file>]
//
// The file name holds account identifiers and the document holds the user's saved model and effort,
// so neither is copied. `section` is main, overflow (the picker's More models group) or deprecated;
// a `disabled` row is not offered by the picker. `aliases` is what fable, haiku, opus and sonnet
// resolve to on this account's first-party provider. `rawDefaultEffort` and `maxInputTokens` are the
// cache's own claims: the picker's `(default)` marker stays the evidence for a Cats default, and the
// input limit is the model's, not the context window a session gets.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const text = (value) => (typeof value === 'string' && value.trim() ? value : undefined);
const count = (value) => (Number.isInteger(value) && value > 0 ? value : undefined);

export function projectClaudeModelCatalog(cache, { observedOn, cliVersion } = {}) {
  const config = cache?.catalog?.config;
  if (!Array.isArray(config?.models)) throw new Error('Not a Claude Code model catalog: catalog.config.models is missing.');
  const aliases = Object.entries(config.provider_alias_targets ?? {})
    .filter(([, target]) => text(target?.default))
    .map(([alias, target]) => [alias, target.default]);
  return {
    observedOn,
    cliVersion,
    sourceClass: 'CLI-owned-account-cache',
    cacheSchemaVersion: cache.version,
    fetchedAt: cache.fetchedAt && Number.isFinite(new Date(cache.fetchedAt).getTime()) ? new Date(cache.fetchedAt).toISOString() : undefined,
    surface: text(cache.catalog.surface),
    source: '<config dir>/cache/model-catalog cache written by the signed-in CLI; account identifiers and the saved selection omitted.',
    aliases: Object.fromEntries(aliases),
    models: config.models.map((model) => {
      if (!text(model?.id)) throw new Error('A Claude Code model catalog row has no id.');
      const options = model.thinking?.type === 'effort' ? model.thinking.effort_options : undefined;
      return {
        id: model.id,
        name: text(model.name),
        description: text(model.description),
        section: text(model.section),
        disabled: model.disabled === true ? true : undefined,
        efforts: Array.isArray(options) ? options.map((option) => option.id) : undefined,
        rawDefaultEffort: text(model.runtime?.default_effort),
        maxInputTokens: count(model.runtime?.max_input_tokens),
        maxOutputTokens: count(model.runtime?.max_output_tokens),
      };
    }),
  };
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      cache: { type: 'string' },
      'observed-on': { type: 'string' },
      'cli-version': { type: 'string' },
      output: { type: 'string' },
    },
  });
  if (!values.cache) throw new Error('Pass --cache <config dir>/cache/model-catalog/<ids>-cc.json (not the .badges.json beside it).');
  const observedOn = values['observed-on'] ?? new Date().toISOString().slice(0, 10);
  let cache;
  try {
    cache = readFileSync(values.cache, 'utf8');
  } catch (error) {
    // Node's own message repeats the path, whose file name holds account identifiers.
    throw new Error(`The --cache file could not be read (${error.code ?? 'unknown error'}).`);
  }
  const projection = projectClaudeModelCatalog(JSON.parse(cache), { observedOn, cliVersion: values['cli-version'] });
  const body = `${JSON.stringify(projection, null, 2)}\n`;
  if (values.output) writeFileSync(values.output, body, 'utf8');
  else process.stdout.write(body);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

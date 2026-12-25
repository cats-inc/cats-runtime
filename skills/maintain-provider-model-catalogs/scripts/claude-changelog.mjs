#!/usr/bin/env node

// Reads the release notes that an installed Claude Code binary embeds for its recent versions.
// The notes are one JavaScript string or template literal that starts with "## <version>".
// Builds by 2.1.347 embed none: Claude Code downloads its public changelog to
// `<config dir>/cache/changelog.md` instead, which is read when the binary holds no literal.
// This is static-artifact evidence: it says what a version changed, not what an account's
// picker offers. It never launches Claude Code and reads no settings or credentials.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const BACKSLASH = 0x5c;
const QUOTE = 0x27;
const DOUBLE_QUOTE = 0x22;
const BACKTICK = 0x60;
const HEADING = /^## (\d+\.\d+\.\d+)$/;

function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

// Decodes the escapes a bundler writes into a single-quoted literal.
function decodeLiteral(raw) {
  return raw.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[^xu])/g, (_, escape) => {
    if (escape.length > 1) return String.fromCharCode(parseInt(escape.slice(1), 16));
    return { n: '\n', r: '\r', t: '\t', 0: '\0' }[escape] ?? escape;
  });
}

// Returns every string or template literal that starts with a version heading. Builds up to
// 2.1.285 embed a single-quoted literal, 2.1.286 to at least 2.1.296 a template literal, and
// 2.1.300 and later a double-quoted literal.
function findChangelogLiterals(buffer) {
  const literals = [];
  for (const quote of [QUOTE, DOUBLE_QUOTE, BACKTICK]) {
    const needle = Buffer.from([quote, ...Buffer.from('## ')]);
    for (let at = buffer.indexOf(needle); at >= 0; at = buffer.indexOf(needle, at + 1)) {
      const heading = buffer.subarray(at + 1, at + 40).toString('latin1');
      // A template literal can hold real line breaks instead of `\n` escapes.
      if (!/^## \d+\.\d+\.\d+(?:\\n|\r?\n)/.test(heading)) continue;
      let end = at + 1;
      while (end < buffer.length && buffer[end] !== quote) end += buffer[end] === BACKSLASH ? 2 : 1;
      literals.push(decodeLiteral(buffer.subarray(at + 1, end).toString('utf8')));
    }
  }
  return literals;
}

function parseSections(text) {
  const sections = [];
  for (const line of text.split('\n')) {
    const heading = HEADING.exec(line.trim());
    if (heading) {
      sections.push({ version: heading[1], entries: [] });
    } else if (sections.length > 0 && line.startsWith('- ')) {
      sections[sections.length - 1].entries.push(line.slice(2));
    }
  }
  return sections;
}

// The cached changelog's sections up to the installed version: the cache is downloaded on its own
// schedule, so it can also describe versions this machine does not have. A cache that ends at or
// before `since` says nothing about the newer versions, so it is an error rather than an empty,
// clean-looking result. Some versions have no section at all, so how far the cache reaches is read
// from its newest section, before the newer ones are left out.
function readCachedSections(cachePath, since, installed) {
  let text;
  try {
    text = readFileSync(resolve(cachePath), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('No embedded changelog literal was found in this binary, and Claude Code has no cached changelog.');
  }
  const sections = parseSections(text);
  if (sections.length === 0) throw new Error('No embedded changelog literal was found, and the cached changelog has no version headings.');
  if (since && compareVersions(sections[0].version, since) <= 0) {
    throw new Error(`No embedded changelog literal was found, and the cached changelog ends at ${sections[0].version}.`);
  }
  return {
    sections: sections.filter((section) => !installed || compareVersions(section.version, installed) <= 0),
    newestCached: sections[0].version,
  };
}

export function readClaudeChangelog({ binaryPath, cachePath, since, installed, grep }) {
  const buffer = readFileSync(resolve(binaryPath));
  const literals = findChangelogLiterals(buffer);
  if (literals.length === 0 && !cachePath) throw new Error('No embedded changelog literal was found in this binary.');
  // Prefer the literal with the most version sections when a bundle carries more than one.
  const embedded = literals.length > 0;
  const { sections, newestCached } = embedded
    ? { sections: literals.map(parseSections).sort((a, b) => b.length - a.length)[0], newestCached: null }
    : readCachedSections(cachePath, since, installed);
  const newest = sections[0]?.version ?? null;
  const filter = grep ? new RegExp(grep, 'i') : null;
  const selected = sections
    .filter((section) => !since || compareVersions(section.version, since) > 0)
    .map((section) => ({
      version: section.version,
      entries: filter ? section.entries.filter((entry) => filter.test(entry)) : section.entries,
    }));
  return {
    source: embedded ? 'embedded' : 'cache',
    // A build embeds notes up to its previous release, so only a cache can be behind its build.
    endsBeforeInstalled: Boolean(newestCached && installed && compareVersions(newestCached, installed) < 0),
    sha256: createHash('sha256').update(buffer).digest('hex'),
    newestEmbeddedVersion: newest,
    oldestEmbeddedVersion: sections[sections.length - 1]?.version ?? null,
    since: since ?? null,
    grep: grep ?? null,
    sections: selected,
  };
}

function cliUsage() {
  return [
    'Usage:',
    '  claude-changelog.mjs --binary <claude executable> [--cache <changelog.md>] [--installed <version>]',
    '                       [--since <version>] [--grep <regex>]',
    '',
    'Prints the embedded release notes newer than --since (exclusive) as JSON. --grep keeps only',
    'matching entries, case-insensitively. A build embeds notes up to its previous release, so the',
    'newest section can be older than the binary itself. Builds by 2.1.347 embed none; pass the',
    'changelog Claude Code downloads, normally ~/.claude/cache/changelog.md, as --cache. With',
    '--installed, newer cached notes are left out and endsBeforeInstalled says when the cache lags.',
  ].join('\n');
}

function main() {
  try {
    const { values } = parseArgs({ options: {
      binary: { type: 'string' },
      cache: { type: 'string' },
      since: { type: 'string' },
      installed: { type: 'string' },
      grep: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    } });
    if (values.help || !values.binary) {
      process.stdout.write(`${cliUsage()}\n`);
      if (!values.help) process.exitCode = 1;
      return;
    }
    for (const name of ['since', 'installed']) {
      if (values[name] && !/^\d+\.\d+\.\d+$/.test(values[name])) throw new Error(`--${name} must be a version such as 2.1.282.`);
    }
    const result = readClaudeChangelog({ binaryPath: values.binary, cachePath: values.cache, since: values.since, installed: values.installed, grep: values.grep });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}

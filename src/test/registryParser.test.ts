/**
 * registryParser.test.ts
 *
 * Run with: `npm test`
 *
 * Exercises the registry parser and the macro expander against the files in
 * `test-fixtures/`. Covers:
 *
 *   • flat register_block
 *   • flat register_event
 *   • flat register_shock (singleton, empty key)
 *   • templated register_state loop (via Python AST)
 *
 * Registers a `vscode` module stub (see ./vscodeStub) before loading anything
 * that imports 'vscode', so the parser can run under plain Node.
 *
 * Exits non-zero on any assertion failure so it can gate `vsce package`.
 */

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Module from 'node:module';

// ─── Register the vscode stub BEFORE requiring any src/ module ───────────
//
// Node resolves `require('vscode')` through Module._resolveFilename, so the
// hook must be installed before any transitive import chain touches it.

const stubPath = require.resolve('./vscodeStub');
const origResolve = (Module as unknown as {
    _resolveFilename: (request: string, ...rest: unknown[]) => string;
})._resolveFilename;
(Module as unknown as {
    _resolveFilename: (request: string, ...rest: unknown[]) => string;
})._resolveFilename = function (request: string, ...rest: unknown[]): string {
    if (request === 'vscode') { return stubPath; }
    return origResolve.call(this, request, ...rest);
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseRegistryText } = require('../registryParser') as typeof import('../registryParser');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { expansionLines, resolveEntryBody } =
    require('../macroExpander') as typeof import('../macroExpander');

// ─── Helpers ─────────────────────────────────────────────────────────────

const FIXTURES = path.resolve(__dirname, '..', '..', 'test-fixtures');
let failures = 0;
let passed = 0;

function test(name: string, fn: () => void): void {
    try {
        fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.log(`  ✗ ${name}`);
        console.log(String(err instanceof Error ? err.stack ?? err.message : err));
    }
}

function loadFixture(): ReturnType<typeof parseRegistryText> {
    const fp = path.join(FIXTURES, 'trace_registry.py');
    const source = fs.readFileSync(fp, 'utf8');
    const stat = fs.statSync(fp);
    return parseRegistryText(fp, source, stat.mtimeMs);
}

// ─── Tests ───────────────────────────────────────────────────────────────

console.log('registryParser.test.ts');

test('parses fixture without error', () => {
    const reg = loadFixture();
    assert.ok(reg.entries.size > 0, 'no entries parsed');
});

test('flat block entry is recognised', () => {
    const reg = loadFixture();
    const entry = reg.entries.get('block:import_trace_writers');
    assert.ok(entry, 'block:import_trace_writers missing');
    assert.equal(entry.source, 'flat');
    assert.match(entry.rawBody, /from \.\.trace_writers import/);
});

test('flat event entry is recognised', () => {
    const reg = loadFixture();
    const key =
        'event:PHASE_AFTER_REBALANCE:EVENT_STOCK_SELL:ACCOUNT_TAXABLE:ASSET_STOCK';
    const entry = reg.entries.get(key);
    assert.ok(entry, `${key} missing`);
    assert.equal(entry.source, 'flat');
    assert.match(entry.rawBody, /write_event/);
});

test('shock singleton entry is recognised (keyless)', () => {
    const reg = loadFixture();
    const entry = reg.entries.get('shock:');
    assert.ok(entry, 'shock: missing');
    assert.equal(entry.source, 'flat');
    assert.equal(entry.kind, 'shock');
    assert.equal(entry.key, '');
    assert.match(entry.rawBody, /write_shock/);
});

test('templated state loop produces all phases', () => {
    const reg = loadFixture();
    const expectedPhases = [
        'PHASE_MONTH_START',
        'PHASE_AFTER_REBALANCE',
        'PHASE_AFTER_INFLATION',
    ];
    for (const phase of expectedPhases) {
        const entry = reg.entries.get(`state:${phase}`);
        assert.ok(entry, `state:${phase} missing`);
        assert.equal(
            entry.source, 'template',
            `state:${phase} should be templated, was ${entry.source} ` +
            `(regression: snake_case vs camelCase from Python AST)`
        );
        if (entry.source === 'template') {
            assert.equal(entry.placeholder, 'phase');
            assert.equal(entry.templateName, 'STATE_ENTRY_TEMPLATE');
            assert.match(entry.rawBody, /\$phase/);
        }
    }
});

test('no "body will be empty" fallthrough for templated loop', () => {
    // The regression we just fixed: if the Python AST key name didn't map
    // through, every loop phase fell through to source:'flat' with empty
    // rawBody. Assert none of the state:* entries are flat with empty body.
    const reg = loadFixture();
    for (const [key, entry] of reg.entries) {
        if (!key.startsWith('state:')) { continue; }
        assert.ok(
            !(entry.source === 'flat' && entry.rawBody === ''),
            `state entry ${key} fell through to empty-flat body ` +
            `(template extraction broke)`
        );
    }
});

test('resolveEntryBody renders $phase placeholder', () => {
    const reg = loadFixture();
    const entry = reg.entries.get('state:PHASE_MONTH_START');
    assert.ok(entry, 'state:PHASE_MONTH_START missing');
    const body = resolveEntryBody(entry);
    assert.ok(body, 'resolveEntryBody returned undefined');
    assert.ok(
        body!.includes('PHASE_MONTH_START'),
        `rendered body should include PHASE_MONTH_START, got:\n${body}`
    );
    assert.ok(
        !body!.includes('$phase'),
        `rendered body should not still contain $phase, got:\n${body}`
    );
});

test('resolveEntryBody passes shock body through verbatim', () => {
    const reg = loadFixture();
    const entry = reg.entries.get('shock:');
    assert.ok(entry);
    const body = resolveEntryBody(entry);
    assert.ok(body);
    assert.ok(body!.includes('write_shock'));
});

test('expansionLines indents to target column', () => {
    const reg = loadFixture();
    const entry = reg.entries.get('state:PHASE_MONTH_START');
    assert.ok(entry);
    const body = resolveEntryBody(entry)!;
    const lines = expansionLines(body, '        ');   // 8 spaces
    assert.ok(lines.length > 0);
    for (const line of lines) {
        if (line.trim() === '') { continue; }
        assert.ok(
            line.startsWith('        '),
            `line not indented to 8 spaces: ${JSON.stringify(line)}`
        );
    }
});

test('rebalance.py fixture contains every macro kind', () => {
    // Sanity: the source-side fixture should exercise each marker so manual
    // testing in VSCode covers all four kinds.
    const src = fs.readFileSync(path.join(FIXTURES, 'rebalance.py'), 'utf8');
    assert.match(src, /# TRACE_BLOCK\(/);
    assert.match(src, /# TRACE_EVENT\(/);
    assert.match(src, /# TRACE_STATE\(/);
    assert.match(src, /# TRACE_SHOCK\(\s*\)/);
});

// ─── Summary ─────────────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failures} failed`);
if (failures > 0) {
    process.exit(1);
}

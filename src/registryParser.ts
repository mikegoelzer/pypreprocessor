/**
 * registryParser.ts
 *
 * Parses a pyretire-style `trace_registry.py` file into a map of macro keys
 * to their stored code bodies.
 *
 * Three entry shapes are supported:
 *
 * 1. Flat calls — one key per call, body literally between `"""..."""`:
 *
 *        registry.register_block("name", """\...""", source="...")
 *        registry.register_event("PHASE:EVENT:ACCOUNT:ASSET", """\...""", ...)
 *        registry.register_state("PHASE_NAME", """\...""", ...)
 *
 * 2. Shock — a singleton with no key; body is the first (and only body) arg:
 *
 *        registry.register_shock("""\
 *        write_shock(...)
 *        """, source="...")
 *
 *    Stored under the key `shock:` (kind "shock", key "").
 *
 * 3. Templated loop registrations — a `string.Template` shared across a loop:
 *
 *        _state_tmpl = Template("""\
 *        ...  $phase  ...
 *        """)
 *        for _phase in ["PHASE_MONTH_START", "PHASE_AFTER_INFLATION", ...]:
 *            registry.register_state(_phase, _state_tmpl.substitute(phase=_phase), ...)
 *
 *    The loop body is extracted via Python's `ast` module (subprocess) for
 *    reliable handling of multi-line lists, quoted string items, and arbitrary
 *    variable names.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as log from './log';
import { extractLoopRegistrations } from './pythonAstExtract';

export type MacroKind = 'block' | 'event' | 'state' | 'shock';

interface BaseEntry {
    kind: MacroKind;
    /** The macro key — block name, event 4-tuple, state phase, or "" for shock. */
    key: string;
    /** Raw text between the opening `"""` and closing `"""`, verbatim. */
    rawBody: string;
    /** Character offset in the source file of the first char after the opening `"""`. */
    bodyStart: number;
    /** Character offset of the closing `"""` (exclusive of those three quotes). */
    bodyEnd: number;
}

export interface FlatEntry extends BaseEntry {
    source: 'flat';
}

export interface TemplatedEntry extends BaseEntry {
    source: 'template';
    /** Python `string.Template` placeholder name, e.g. `phase`. */
    placeholder: string;
    /** Template variable name, for diagnostics. */
    templateName: string;
}

export type RegistryEntry = FlatEntry | TemplatedEntry;

export interface Registry {
    /** Absolute path to the registry file. */
    filePath: string;
    /** All entries, keyed by `${kind}:${key}`. */
    entries: Map<string, RegistryEntry>;
    /** File mtime at parse time (used for cache invalidation). */
    mtime: number;
    /** Raw file contents at parse time (kept for writers to edit in place). */
    source: string;
}

// ─── Flat register_* (block / event / state) ─────────────────────────
//
//   registry.register_block("name", """body""")
//   registry.register_event("KEY",  """body""")
//   registry.register_state("KEY",  """body""")
//
const REGISTER_CALL_RE =
    /registry\s*\.\s*register_(block|event|state)\s*\(\s*"([^"\\]*(?:\\.[^"\\]*)*)"\s*,\s*"""([\s\S]*?)"""/g;

// ─── Shock: body is the first positional arg, no key ─────────────────
//
//   registry.register_shock("""body""", source="...")
//
const REGISTER_SHOCK_RE =
    /registry\s*\.\s*register_shock\s*\(\s*"""([\s\S]*?)"""/g;

// ─── Template assignments ─────────────────────────────────────────────
//
//   NAME = Template("""body""")
//   NAME = string.Template("""body""")
//   NAME = (Template("""body"""))
//
const TEMPLATE_ASSIGN_RE =
    /(\w+)\s*=\s*\(?\s*(?:string\s*\.\s*)?Template\s*\(\s*"""([\s\S]*?)"""/g;

interface TemplateDecl {
    name: string;
    rawBody: string;
    bodyStart: number;
    bodyEnd: number;
}

function parseTemplates(source: string, filePath: string): Map<string, TemplateDecl> {
    const out = new Map<string, TemplateDecl>();
    TEMPLATE_ASSIGN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TEMPLATE_ASSIGN_RE.exec(source)) !== null) {
        const name = m[1];
        const rawBody = m[2];
        const bodyEnd = m.index + m[0].length - 3;
        const bodyStart = bodyEnd - rawBody.length;

        if (
            source.slice(bodyStart, bodyEnd) !== rawBody ||
            source.slice(bodyStart - 3, bodyStart) !== '"""' ||
            source.slice(bodyEnd, bodyEnd + 3) !== '"""'
        ) {
            log.error(
                `registry parse: Template("${name}") offset self-check failed in ${filePath} — skipping`
            );
            continue;
        }

        if (out.has(name)) {
            log.warn(`duplicate Template variable '${name}' in ${filePath} (keeping first)`);
            continue;
        }
        out.set(name, { name, rawBody, bodyStart, bodyEnd });
    }
    return out;
}

export function parseRegistryText(filePath: string, source: string, mtime: number): Registry {
    const entries = new Map<string, RegistryEntry>();

    // ── Flat register_block / register_event / register_state ────────
    REGISTER_CALL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REGISTER_CALL_RE.exec(source)) !== null) {
        const kind = m[1] as MacroKind;
        const key = unescapePythonString(m[2]);
        const rawBody = m[3];

        const bodyEnd = m.index + m[0].length - 3;
        const bodyStart = bodyEnd - rawBody.length;

        if (
            source.slice(bodyStart, bodyEnd) !== rawBody ||
            source.slice(bodyStart - 3, bodyStart) !== '"""' ||
            source.slice(bodyEnd, bodyEnd + 3) !== '"""'
        ) {
            log.error(
                `registry parse: offset self-check failed for ${kind}("${key}") in ${filePath} — skipping`
            );
            continue;
        }

        const mapKey = `${kind}:${key}`;
        if (entries.has(mapKey)) {
            log.warn(`duplicate registry entry '${mapKey}' in ${filePath} (keeping first)`);
            continue;
        }
        entries.set(mapKey, { source: 'flat', kind, key, rawBody, bodyStart, bodyEnd });
    }

    // ── Flat register_shock (no key — singleton per registry) ────────
    REGISTER_SHOCK_RE.lastIndex = 0;
    while ((m = REGISTER_SHOCK_RE.exec(source)) !== null) {
        const rawBody = m[1];
        const bodyEnd = m.index + m[0].length - 3;
        const bodyStart = bodyEnd - rawBody.length;

        if (
            source.slice(bodyStart, bodyEnd) !== rawBody ||
            source.slice(bodyStart - 3, bodyStart) !== '"""' ||
            source.slice(bodyEnd, bodyEnd + 3) !== '"""'
        ) {
            log.error(`registry parse: offset self-check failed for shock in ${filePath} — skipping`);
            continue;
        }

        const mapKey = 'shock:';
        if (entries.has(mapKey)) {
            log.warn(`duplicate register_shock in ${filePath} (keeping first)`);
            continue;
        }
        entries.set(mapKey, {
            source: 'flat',
            kind: 'shock',
            key: '',
            rawBody,
            bodyStart,
            bodyEnd,
        });
    }

    // ── Loop-based templated registrations (via Python AST) ──────────
    //
    // Python's ast module is used rather than regex so that multi-line lists,
    // quoted string items, and arbitrary variable names are handled robustly.
    const templates = parseTemplates(source, filePath);
    const loopResults = extractLoopRegistrations(filePath);

    for (const loop of loopResults) {
        const tpl = loop.templateName ? templates.get(loop.templateName) : undefined;

        for (const phase of loop.phases) {
            const mapKey = `${loop.kind}:${phase}`;

            if (entries.has(mapKey)) {
                log.warn(
                    `registry parse: '${mapKey}' already defined (flat or earlier loop) in ${filePath} — keeping first`
                );
                continue;
            }

            if (tpl && loop.placeholder) {
                // Full template entry: body lives in the Template("""...""") block.
                entries.set(mapKey, {
                    source: 'template',
                    kind: loop.kind,
                    key: phase,
                    rawBody: tpl.rawBody,
                    bodyStart: tpl.bodyStart,
                    bodyEnd: tpl.bodyEnd,
                    placeholder: loop.placeholder,
                    templateName: loop.templateName!,
                });
            } else {
                // The loop doesn't use .substitute() — treat as flat with an
                // empty body stub so at least the macro is "known".
                log.warn(
                    `registry parse: loop for '${mapKey}' in ${filePath} has no ` +
                    `recognisable Template.substitute() call — body will be empty`
                );
                entries.set(mapKey, {
                    source: 'flat',
                    kind: loop.kind,
                    key: phase,
                    rawBody: '',
                    bodyStart: 0,
                    bodyEnd: 0,
                });
            }
        }
    }

    // Summary log.
    const templateNames = Array.from(templates.keys());
    const flatCount = Array.from(entries.values()).filter((e) => e.source === 'flat').length;
    const tmplCount = entries.size - flatCount;
    const summary: string[] = [
        `${entries.size} entries (${flatCount} flat, ${tmplCount} templated); ` +
        `${templateNames.length} Template object(s)` +
        (templateNames.length ? `: ${templateNames.join(', ')}` : ''),
    ];
    for (const [k, v] of entries) {
        summary.push(`  [${v.source === 'template' ? 'tmpl' : 'flat'}] ${k}`);
    }
    log.info(`parsed ${filePath}: ${summary.join('\n')}`);

    return { filePath, entries, mtime, source };
}

function unescapePythonString(s: string): string {
    return s.replace(/\\(["\\])/g, '$1');
}

const cache = new Map<string, Registry>();

export function registryPathFor(sourceFilePath: string): string {
    const config = vscode.workspace.getConfiguration('pypreprocessor');
    const registryFileName: string = config.get('registryFileName') ?? 'trace_registry.py';
    return path.join(path.dirname(sourceFilePath), registryFileName);
}

export function loadRegistry(sourceFilePath: string): Registry | undefined {
    const registryPath = registryPathFor(sourceFilePath);

    let stat: fs.Stats;
    try {
        stat = fs.statSync(registryPath);
    } catch {
        return undefined;
    }

    const cached = cache.get(registryPath);
    if (cached && cached.mtime === stat.mtimeMs) {
        return cached;
    }

    let source: string;
    try {
        source = fs.readFileSync(registryPath, 'utf8');
    } catch (err) {
        log.error(`failed to read registry ${registryPath}`, err);
        return undefined;
    }

    const registry = parseRegistryText(registryPath, source, stat.mtimeMs);
    if (registry.entries.size === 0) {
        return undefined;
    }
    cache.set(registryPath, registry);
    return registry;
}

export function invalidateRegistryCache(registryPath?: string): void {
    if (registryPath) {
        cache.delete(registryPath);
    } else {
        cache.clear();
    }
}

export function watchRegistry(registryPath: string, onChange: () => void): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(path.dirname(registryPath), path.basename(registryPath))
    );
    const handler = () => {
        invalidateRegistryCache(registryPath);
        onChange();
    };
    watcher.onDidChange(handler);
    watcher.onDidCreate(handler);
    watcher.onDidDelete(handler);
    return watcher;
}

/**
 * Given a raw body string as it appears between `"""..."""`, return the list
 * of lines that represent the code value.
 */
export function bodyToLines(rawBody: string): string[] {
    let s = rawBody;
    if (s.startsWith('\\\r\n')) {
        s = s.slice(3);
    } else if (s.startsWith('\\\n')) {
        s = s.slice(2);
    }
    if (s.endsWith('\r\n')) {
        s = s.slice(0, -2);
    } else if (s.endsWith('\n')) {
        s = s.slice(0, -1);
    }
    return s.split(/\r?\n/);
}

/** Inverse of {@link bodyToLines}. */
export function linesToBody(lines: string[]): string {
    return '\\\n' + lines.join('\n') + '\n';
}

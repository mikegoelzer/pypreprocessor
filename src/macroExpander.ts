/**
 * macroExpander.ts
 *
 * Detects, expands, and collapses the three pyretire trace markers:
 *
 *   # TRACE_STATE(PHASE_AFTER_INFLATION)
 *   # TRACE_EVENT(PHASE:EVENT:ACCOUNT:ASSET)
 *   # TRACE_BLOCK(block_name)
 *
 * Expanded form matches the preprocessor's output:
 *
 *   # [EXPANDED] TRACE_BLOCK(block_name)
 *   <expanded lines>
 *   # [/EXPANDED] TRACE_BLOCK(block_name)
 *
 * Expansion mirrors `pyretire.preprocessor._indent_expansion`:
 *   1. dedent the stored body,
 *   2. drop leading/trailing blank lines,
 *   3. re-indent each non-blank line to match the marker's column.
 *
 * The reverse transform (sync-back) lives in syncOnSave.ts.
 */

import * as vscode from 'vscode';
import { loadRegistry, bodyToLines, Registry, RegistryEntry } from './registryParser';
import { renderTemplate } from './templateUtil';
import * as log from './log';

export type MacroKind = 'STATE' | 'EVENT' | 'BLOCK' | 'SHOCK';

/** Unexpanded marker lines — own line, any indent. */
export const TRACE_STATE_RE = /^(\s*)#\s*TRACE_STATE\((\w+)\)\s*$/;
export const TRACE_EVENT_RE = /^(\s*)#\s*TRACE_EVENT\(([^)]+)\)\s*$/;
export const TRACE_BLOCK_RE = /^(\s*)#\s*TRACE_BLOCK\((\w+)\)\s*$/;
/** TRACE_SHOCK takes no arguments — parens are always empty. */
export const TRACE_SHOCK_RE = /^(\s*)#\s*TRACE_SHOCK\(\s*\)\s*$/;

/** Expanded begin / end sentinel lines.
 *  SHOCK uses empty parens; others use ([^)]+). */
export const EXPANDED_BEGIN_RE =
    /^(\s*)#\s*\[EXPANDED\]\s*TRACE_(STATE|EVENT|BLOCK|SHOCK)\(([^)]*)\)\s*$/;
export const EXPANDED_END_RE =
    /^(\s*)#\s*\[\/EXPANDED\]\s*TRACE_(STATE|EVENT|BLOCK|SHOCK)\(([^)]*)\)\s*$/;

export interface MacroSite {
    kind: MacroKind;
    /** For EVENT this is the full colon-delimited string. */
    key: string;
    /** 0-based line of the unexpanded `# TRACE_X(...)` line, if present. */
    callLine: number | null;
    /** 0-based line of `# [EXPANDED] TRACE_X(...)`, if expanded. */
    beginLine: number | null;
    /** 0-based line of `# [/EXPANDED] TRACE_X(...)`, if expanded. */
    endLine: number | null;
    /** Whitespace prefix of the marker line (call or begin). */
    indent: string;
}

interface MatchResult {
    kind: MacroKind;
    key: string;
    indent: string;
}

function matchCall(line: string): MatchResult | null {
    let m = TRACE_BLOCK_RE.exec(line);
    if (m) { return { kind: 'BLOCK', key: m[2], indent: m[1] }; }
    m = TRACE_EVENT_RE.exec(line);
    if (m) { return { kind: 'EVENT', key: m[2].trim(), indent: m[1] }; }
    m = TRACE_STATE_RE.exec(line);
    if (m) { return { kind: 'STATE', key: m[2], indent: m[1] }; }
    m = TRACE_SHOCK_RE.exec(line);
    if (m) { return { kind: 'SHOCK', key: '', indent: m[1] }; }
    return null;
}

function matchBegin(line: string): MatchResult | null {
    const m = EXPANDED_BEGIN_RE.exec(line);
    if (!m) { return null; }
    return { kind: m[2] as MacroKind, key: m[3].trim(), indent: m[1] };
}

function matchEnd(line: string): { kind: MacroKind; key: string } | null {
    const m = EXPANDED_END_RE.exec(line);
    if (!m) { return null; }
    return { kind: m[2] as MacroKind, key: m[3].trim() };
}

/**
 * Scan a document and return every macro site it contains.
 *
 * A site is either:
 *   - an unexpanded call line alone, or
 *   - an unexpanded call line followed by `[EXPANDED] ... [/EXPANDED]`, or
 *   - a standalone `[EXPANDED] ... [/EXPANDED]` pair (no call line — happens
 *     when the user manually expanded without the call marker present).
 */
export function findMacroSites(document: vscode.TextDocument): MacroSite[] {
    const sites: MacroSite[] = [];
    const n = document.lineCount;

    let i = 0;
    while (i < n) {
        const text = document.lineAt(i).text;

        const call = matchCall(text);
        if (call) {
            // Look ahead for a matching [EXPANDED] block immediately after.
            let beginLine: number | null = null;
            let endLine: number | null = null;
            if (i + 1 < n) {
                const next = matchBegin(document.lineAt(i + 1).text);
                if (next && next.kind === call.kind && next.key === call.key) {
                    beginLine = i + 1;
                    for (let j = i + 2; j < n; j++) {
                        const e = matchEnd(document.lineAt(j).text);
                        if (e && e.kind === call.kind && e.key === call.key) {
                            endLine = j;
                            break;
                        }
                    }
                }
            }
            sites.push({
                kind: call.kind,
                key: call.key,
                callLine: i,
                beginLine,
                endLine,
                indent: call.indent,
            });
            i = endLine !== null ? endLine + 1 : i + 1;
            continue;
        }

        const begin = matchBegin(text);
        if (begin) {
            // Orphan expanded block (no preceding call line) — still track it
            // so collapse can remove it.
            let endLine: number | null = null;
            for (let j = i + 1; j < n; j++) {
                const e = matchEnd(document.lineAt(j).text);
                if (e && e.kind === begin.kind && e.key === begin.key) {
                    endLine = j;
                    break;
                }
            }
            sites.push({
                kind: begin.kind,
                key: begin.key,
                callLine: null,
                beginLine: i,
                endLine,
                indent: begin.indent,
            });
            i = endLine !== null ? endLine + 1 : i + 1;
            continue;
        }

        i++;
    }

    return sites;
}

export function isExpanded(site: MacroSite): boolean {
    return site.beginLine !== null && site.endLine !== null;
}

/**
 * URIs for which the next save should bypass the `onWillSaveTextDocument`
 * strip and `onDidSaveTextDocument` regenerate. Used by `silentSave` to
 * persist expand/collapse edits to disk (clearing the dirty indicator)
 * without triggering the preprocessor pipeline.
 */
export const bypassSaveHooks = new Set<string>();

/**
 * Silently save the document with bypass flags so the save hooks in
 * extension.ts skip stripping and regeneration. This lets expand/collapse
 * clear the dirty indicator without side effects.
 */
async function silentSave(document: vscode.TextDocument): Promise<void> {
    const key = document.uri.toString();
    bypassSaveHooks.add(key);
    try {
        await document.save();
    } catch (err) {
        bypassSaveHooks.delete(key);
        log.warn(`silent save failed: ${err}`);
    }
}

/** Find a site at or within the given line number. */
export function findSiteAtLine(sites: MacroSite[], line: number): MacroSite | undefined {
    return sites.find((s) => {
        if (s.callLine === line) { return true; }
        if (s.beginLine !== null && s.endLine !== null) {
            const start = s.callLine ?? s.beginLine;
            return line >= start && line <= s.endLine;
        }
        return false;
    });
}

// ─────────────────────────────────────────────────────────────────────
//  Dedent / re-indent (mirrors pyretire.preprocessor._indent_expansion)
// ─────────────────────────────────────────────────────────────────────

function leadingWhitespace(line: string): string {
    const m = line.match(/^[ \t]*/);
    return m ? m[0] : '';
}

/** Remove common leading whitespace across non-blank lines. */
export function dedent(lines: string[]): string[] {
    let minIndent: string | null = null;
    for (const line of lines) {
        if (line.trim() === '') { continue; }
        const lead = leadingWhitespace(line);
        if (minIndent === null) {
            minIndent = lead;
            continue;
        }
        // Shrink minIndent to its common prefix with lead.
        let k = 0;
        const limit = Math.min(minIndent.length, lead.length);
        while (k < limit && minIndent[k] === lead[k]) { k++; }
        minIndent = minIndent.slice(0, k);
        if (minIndent === '') { break; }
    }
    const strip = minIndent ?? '';
    if (strip === '') { return [...lines]; }
    return lines.map((line) => (line.trim() === '' ? '' : line.slice(strip.length)));
}

/** Re-indent dedented lines to `targetIndent`; blank lines stay empty. */
export function reIndent(lines: string[], targetIndent: string): string[] {
    return lines.map((line) => (line.trim() === '' ? '' : targetIndent + line));
}

/**
 * Expand a raw registry body to the lines that should appear between the
 * `[EXPANDED]` markers at the given indent column.
 */
export function expansionLines(rawBody: string, targetIndent: string): string[] {
    let lines = dedent(bodyToLines(rawBody));
    while (lines.length > 0 && lines[0].trim() === '') { lines.shift(); }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') { lines.pop(); }
    return reIndent(lines, targetIndent);
}

/**
 * Resolve the concrete body text for an entry, rendering template
 * placeholders where applicable. Returns undefined on template render errors
 * (missing mapping / bad escape) — the caller should warn and skip.
 */
export function resolveEntryBody(entry: RegistryEntry): string | undefined {
    if (entry.source === 'flat') {
        return entry.rawBody;
    }
    try {
        return renderTemplate(entry.rawBody, { [entry.placeholder]: entry.key });
    } catch (err) {
        log.error(
            `template render failed for ${entry.kind}("${entry.key}") using ${entry.templateName}`,
            err
        );
        return undefined;
    }
}

// ─────────────────────────────────────────────────────────────────────
//  Editor actions
// ─────────────────────────────────────────────────────────────────────

function labelFor(kind: MacroKind, key: string): string {
    if (kind === 'SHOCK') { return 'TRACE_SHOCK()'; }
    return `TRACE_${kind}(${key})`;
}

/**
 * Generated files (`foo_generated.py`) are pyretire's preprocess output;
 * they're always fully-expanded and are re-written on every preprocess run,
 * so showing expand/collapse UI on them is misleading.
 */
export function isGeneratedFile(document: vscode.TextDocument): boolean {
    return document.uri.fsPath.endsWith('_generated.py');
}

/**
 * Per-URI memo of the document's text at the moment of an expand operation,
 * but ONLY when the document was clean at that time. If the user later
 * collapses without editing, we can compare the post-collapse text to this
 * snapshot and, if they match, revert the in-memory edits so the dirty
 * indicator clears without bumping the file's mtime.
 */
const preExpandCleanText = new Map<string, string>();

function recordPreExpand(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    if (document.isDirty) {
        // Can't safely round-trip-clean a doc that was already dirty.
        preExpandCleanText.delete(key);
    } else {
        preExpandCleanText.set(key, document.getText());
    }
}

/**
 * If the post-collapse text equals the text we captured before the matching
 * expand, silently save to disk so the dirty indicator clears. Uses
 * `silentSave` to bypass strip-on-save and regenerate.
 */
async function cleanDirtyIfRoundTrip(document: vscode.TextDocument): Promise<void> {
    const key = document.uri.toString();
    const snapshot = preExpandCleanText.get(key);
    preExpandCleanText.delete(key);
    if (snapshot === undefined) { return; }
    if (!document.isDirty) { return; }
    if (document.getText() !== snapshot) { return; }

    await silentSave(document);
}

function lookupEntry(registry: Registry, kind: MacroKind, key: string) {
    return registry.entries.get(`${kind.toLowerCase()}:${key}`);
}

/** Insert the `[EXPANDED]…[/EXPANDED]` block after a call line. */
export async function expandMacroSite(
    document: vscode.TextDocument,
    site: MacroSite
): Promise<boolean> {
    if (isGeneratedFile(document)) { return false; }
    if (isExpanded(site)) { return false; }
    if (site.callLine === null) { return false; }

    const registry = loadRegistry(document.uri.fsPath);
    if (!registry) {
        log.warn(`no registry found for ${document.uri.fsPath}`);
        vscode.window.showWarningMessage('PyPreprocessor: No trace_registry.py in this directory.');
        return false;
    }

    const entry = lookupEntry(registry, site.kind, site.key);
    if (!entry) {
        const msg = `${labelFor(site.kind, site.key)} not defined in ${registry.filePath}`;
        log.warn(msg);
        vscode.window.showWarningMessage(`PyPreprocessor: ${msg}`);
        return false;
    }

    const resolvedBody = resolveEntryBody(entry);
    if (resolvedBody === undefined) {
        vscode.window.showWarningMessage(
            `PyPreprocessor: Could not render template for ${labelFor(site.kind, site.key)} — see Output.`
        );
        return false;
    }
    const lines = expansionLines(resolvedBody, site.indent);
    const output = [
        `${site.indent}# [EXPANDED] ${labelFor(site.kind, site.key)}`,
        ...lines,
        `${site.indent}# [/EXPANDED] ${labelFor(site.kind, site.key)}`,
    ].join('\n');

    const wasClean = !document.isDirty;

    // Snapshot the clean document text BEFORE we insert, so a later
    // no-op collapse can revert back to clean.
    recordPreExpand(document);

    const insertPos = new vscode.Position(site.callLine + 1, 0);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(document.uri, insertPos, output + '\n');
    const ok = await vscode.workspace.applyEdit(edit);

    // Silently save so the dirty indicator clears. The bypass flags
    // prevent the save hooks from stripping the expansion or running
    // the regenerator.
    if (ok && wasClean) {
        await silentSave(document);
    }

    return ok;
}

/** Remove the `[EXPANDED]…[/EXPANDED]` region, leaving the call line alone. */
export async function collapseMacroSite(
    document: vscode.TextDocument,
    site: MacroSite
): Promise<boolean> {
    if (isGeneratedFile(document)) { return false; }
    if (site.beginLine === null || site.endLine === null) { return false; }
    const range = new vscode.Range(
        new vscode.Position(site.beginLine, 0),
        new vscode.Position(site.endLine + 1, 0)
    );
    const edit = new vscode.WorkspaceEdit();
    edit.delete(document.uri, range);
    const ok = await vscode.workspace.applyEdit(edit);
    if (ok) {
        // If this collapse returns the document bit-for-bit to its clean
        // pre-expand state, clear the dirty indicator for the user. No-op
        // otherwise.
        await cleanDirtyIfRoundTrip(document);
    }
    return ok;
}

export async function expandAllMacros(document: vscode.TextDocument): Promise<void> {
    const sites = findMacroSites(document).filter((s) => !isExpanded(s) && s.callLine !== null);
    let expanded = 0;
    for (let i = sites.length - 1; i >= 0; i--) {
        if (await expandMacroSite(document, sites[i])) { expanded++; }
    }
    if (expanded > 0) {
        vscode.window.showInformationMessage(`PyPreprocessor: Expanded ${expanded} macro(s).`);
    }
}

export async function collapseAllMacros(document: vscode.TextDocument): Promise<void> {
    const sites = findMacroSites(document).filter(isExpanded);
    let collapsed = 0;
    for (let i = sites.length - 1; i >= 0; i--) {
        if (await collapseMacroSite(document, sites[i])) { collapsed++; }
    }
    if (collapsed > 0) {
        vscode.window.showInformationMessage(`PyPreprocessor: Collapsed ${collapsed} macro(s).`);
    }
}

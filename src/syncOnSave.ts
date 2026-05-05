/**
 * syncOnSave.ts
 *
 * On save of a Python document with expanded trace markers, mirror any edits
 * made inside the `[EXPANDED] … [/EXPANDED]` regions back into the matching
 * `register_*` call (flat entries) or shared `Template("""…""")` body
 * (templated entries) in `trace_registry.py`.
 *
 * For flat entries the body replaces 1:1.
 *
 * For templated entries we use an anchor algorithm (see templateUtil.ts):
 * anchor lines (those that mention the placeholder) are preserved verbatim
 * from the template, free lines between anchors come from the user's edit.
 * Multiple expanded sites may share a single template; if they produce
 * conflicting new-template bodies we reject all of them and log the conflict
 * rather than oscillate on every save.
 */

import * as vscode from 'vscode';
import {
    findMacroSites,
    MacroSite,
    isExpanded,
    isGeneratedFile,
    dedent,
} from './macroExpander';
import {
    loadRegistry,
    bodyToLines,
    linesToBody,
    RegistryEntry,
    MacroKind as RegistryKind,
} from './registryParser';
import {
    stripMarkerIndent,
    commonIndent,
    applyIndent,
    applyEditToTemplate,
} from './templateUtil';
import { applyRegistryEdits, PendingEdit } from './registryWriter';
import * as log from './log';

/**
 * Extract the current content of a flat-entry expansion, normalized back to
 * the "dedented" form that would round-trip through `expansionLines`.
 */
function extractFlatBody(
    document: vscode.TextDocument,
    site: MacroSite
): string[] {
    if (site.beginLine === null || site.endLine === null) { return []; }
    const lines: string[] = [];
    for (let i = site.beginLine + 1; i < site.endLine; i++) {
        lines.push(document.lineAt(i).text);
    }
    // Strip the marker's indent off each non-blank line. Using dedent() rather
    // than a literal slice is more forgiving: if the user indented a line
    // slightly differently from the marker, we still get a minimal common
    // prefix and the result reads cleanly in the registry.
    return dedent(lines);
}

/**
 * Extract the edited body for a templated entry. We use a literal strip of
 * the marker indent (not dedent) because the anchor algorithm needs exact
 * per-line equality against the rendered template.
 */
function extractTemplatedBody(
    document: vscode.TextDocument,
    site: MacroSite
): string[] {
    if (site.beginLine === null || site.endLine === null) { return []; }
    const lines: string[] = [];
    for (let i = site.beginLine + 1; i < site.endLine; i++) {
        lines.push(document.lineAt(i).text);
    }
    return stripMarkerIndent(lines, site.indent);
}

function bodiesDiffer(currentLines: string[], registryRawBody: string): boolean {
    const registryLines = dedent(bodyToLines(registryRawBody));

    // Trim trailing blank lines on both sides — the registry writer always
    // appends a single newline before the closing `"""`, which would otherwise
    // create a spurious mismatch every save.
    const a = [...currentLines];
    const b = [...registryLines];
    while (a.length && a[a.length - 1].trim() === '') { a.pop(); }
    while (b.length && b[b.length - 1].trim() === '') { b.pop(); }

    if (a.length !== b.length) { return true; }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) { return true; }
    }
    return false;
}

function newTemplateLinesEqual(a: string[], b: string[]): boolean {
    // Trim trailing blanks for the same reason bodiesDiffer does.
    const x = [...a];
    const y = [...b];
    while (x.length && x[x.length - 1].trim() === '') { x.pop(); }
    while (y.length && y[y.length - 1].trim() === '') { y.pop(); }
    if (x.length !== y.length) { return false; }
    for (let i = 0; i < x.length; i++) {
        if (x[i] !== y[i]) { return false; }
    }
    return true;
}

function kindKey(kind: string): RegistryKind {
    return kind.toLowerCase() as RegistryKind;
}

interface TemplateCandidate {
    entry: Extract<RegistryEntry, { source: 'template' }>;
    site: MacroSite;
    newTemplateLines: string[];
}

/**
 * Main entry: run on every `onDidSaveTextDocument` for Python files.
 *
 * Safe to call on files without trace markers or without a registry — it
 * returns quickly in both cases.
 */
export async function syncDocument(document: vscode.TextDocument): Promise<void> {
    if (document.languageId !== 'python') { return; }
    if (isGeneratedFile(document)) { return; }

    const sites = findMacroSites(document).filter(isExpanded);
    if (sites.length === 0) { return; }

    const registry = loadRegistry(document.uri.fsPath);
    if (!registry) { return; }

    const flatEdits: PendingEdit[] = [];
    // Group templated candidates by template body offsets so we can dedupe /
    // detect conflicts before emitting edits.
    const templateGroups = new Map<string, TemplateCandidate[]>();
    const seenFlat = new Set<string>();

    for (const site of sites) {
        const mapKey = `${kindKey(site.kind)}:${site.key}`;
        const entry = registry.entries.get(mapKey);
        if (!entry) {
            log.warn(
                `sync: TRACE_${site.kind}(${site.key}) has no matching entry in ${registry.filePath}`
            );
            continue;
        }

        if (entry.source === 'flat') {
            if (seenFlat.has(mapKey)) {
                log.warn(
                    `sync: multiple expanded sites for TRACE_${site.kind}(${site.key}); only the first is mirrored`
                );
                continue;
            }
            seenFlat.add(mapKey);

            const currentBody = extractFlatBody(document, site);
            if (!bodiesDiffer(currentBody, entry.rawBody)) { continue; }

            flatEdits.push({ kind: 'flat', entry, newLines: currentBody });
        } else {
            // Templated entry. The template body in the registry file may
            // carry a common leading indent; `expansionLines` dedents it
            // before showing to the user, so we must dedent here too for
            // anchor matching, then re-apply the same prefix before writing.
            const rawTemplateLines = bodyToLines(entry.rawBody);
            const prefix = commonIndent(rawTemplateLines);
            const dedentedTemplate = prefix === ''
                ? rawTemplateLines
                : rawTemplateLines.map((l) => (l.trim() === '' ? '' : l.slice(prefix.length)));

            const editedLines = extractTemplatedBody(document, site);
            const result = applyEditToTemplate(
                dedentedTemplate,
                entry.placeholder,
                entry.key,
                editedLines
            );
            if (!result.ok) {
                log.warn(
                    `sync: TRACE_${site.kind}(${site.key}) via ${entry.templateName}: ${result.reason}`
                );
                vscode.window.showWarningMessage(
                    `PyPreprocessor: Edit to TRACE_${site.kind}(${site.key}) is not safe to mirror ` +
                    `(shared Template ${entry.templateName}). See Output.`
                );
                continue;
            }
            const reindented = applyIndent(result.newTemplateLines, prefix);

            // Skip no-op writes: if linesToBody(reindented) == rawBody we'd
            // just thrash the file's mtime for nothing.
            if (linesToBody(reindented) === entry.rawBody) { continue; }

            const groupKey = `${entry.bodyStart}:${entry.bodyEnd}`;
            const list = templateGroups.get(groupKey) ?? [];
            list.push({
                entry,
                site,
                newTemplateLines: reindented,
            });
            templateGroups.set(groupKey, list);
        }
    }

    const templateEdits: PendingEdit[] = [];
    for (const [, candidates] of templateGroups) {
        if (candidates.length === 0) { continue; }
        // All candidates share the same template body. If they agree, any one
        // will do. If they disagree, reject the whole group — we can't write
        // two different bodies to the same offsets.
        const first = candidates[0];
        let conflict = false;
        for (let i = 1; i < candidates.length; i++) {
            if (!newTemplateLinesEqual(first.newTemplateLines, candidates[i].newTemplateLines)) {
                conflict = true;
                break;
            }
        }
        if (conflict) {
            const labels = candidates
                .map((c) => `TRACE_${c.site.kind}(${c.site.key})`)
                .join(', ');
            log.error(
                `sync: conflicting edits to shared Template ${first.entry.templateName} ` +
                `from ${labels} — no template edits applied`
            );
            vscode.window.showWarningMessage(
                `PyPreprocessor: Conflicting edits to shared Template ${first.entry.templateName} — ` +
                `nothing mirrored. See Output.`
            );
            continue;
        }
        templateEdits.push({
            kind: 'template',
            entry: first.entry,
            newTemplateLines: first.newTemplateLines,
        });
    }

    const edits = [...flatEdits, ...templateEdits];
    if (edits.length === 0) { return; }

    const wrote = applyRegistryEdits(registry, edits);
    if (wrote) {
        log.info(`synced ${edits.length} edit(s) into ${registry.filePath}`);
    }
}

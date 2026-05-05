/**
 * registryWriter.ts
 *
 * Updates entries inside a parsed `trace_registry.py` in place. We operate on
 * character offsets recorded by the parser so the rest of the file — comments,
 * imports, `source="..."` tags — is preserved byte-for-byte.
 *
 * Two edit kinds are supported:
 *
 *   - `flat`     — the new body replaces one `register_*` call's literal body.
 *   - `template` — the new body (with `$placeholder` intact) replaces a
 *                  shared `Template("""…""")` body. Multiple flat / template
 *                  edits in the same registry are applied in a single pass.
 *
 * Edits are applied in reverse offset order so earlier edits keep their
 * offsets valid.
 */

import * as fs from 'fs';
import * as log from './log';
import {
    Registry,
    FlatEntry,
    TemplatedEntry,
    linesToBody,
    invalidateRegistryCache,
} from './registryParser';

export type PendingEdit =
    | { kind: 'flat'; entry: FlatEntry; newLines: string[] }
    | { kind: 'template'; entry: TemplatedEntry; newTemplateLines: string[] };

interface Resolved {
    bodyStart: number;
    bodyEnd: number;
    rawBody: string;
    newBody: string;
    label: string;
}

function resolveEdit(edit: PendingEdit): Resolved {
    if (edit.kind === 'flat') {
        return {
            bodyStart: edit.entry.bodyStart,
            bodyEnd: edit.entry.bodyEnd,
            rawBody: edit.entry.rawBody,
            newBody: linesToBody(edit.newLines),
            label: `${edit.entry.kind}("${edit.entry.key}")`,
        };
    }
    return {
        bodyStart: edit.entry.bodyStart,
        bodyEnd: edit.entry.bodyEnd,
        rawBody: edit.entry.rawBody,
        newBody: linesToBody(edit.newTemplateLines),
        label: `Template ${edit.entry.templateName}`,
    };
}

/**
 * Apply a list of pending edits to the registry file on disk.
 *
 * Skips edits whose new body is byte-identical to the existing body so we
 * don't bump the file's mtime unnecessarily (avoids cascading file-watcher
 * wakeups, e.g. pyretire's watchfiles-based worker supervisor).
 *
 * Returns true if any changes were written.
 */
export function applyRegistryEdits(registry: Registry, edits: PendingEdit[]): boolean {
    if (edits.length === 0) {
        return false;
    }

    // Apply in reverse offset order so earlier edits keep their offsets valid.
    const resolved = edits.map(resolveEdit);
    const indices = resolved
        .map((_, i) => i)
        .sort((a, b) => resolved[b].bodyStart - resolved[a].bodyStart);

    let source = registry.source;
    let changed = false;
    const appliedOffsets = new Set<string>();

    for (const i of indices) {
        const r = resolved[i];
        const offsetKey = `${r.bodyStart}:${r.bodyEnd}`;

        // Guard against the same template body being scheduled twice (caller
        // bug). Second write would succeed against stale-but-valid offsets
        // and clobber the first write.
        if (appliedOffsets.has(offsetKey)) {
            log.warn(
                `registry write: duplicate edit for ${r.label} at ${offsetKey} — skipping`
            );
            continue;
        }

        // Refuse to write unless the offsets still frame this exact body
        // between a pair of `"""`. This catches offset drift from concurrent
        // external edits as well as any future parser bug.
        if (
            source.slice(r.bodyStart, r.bodyEnd) !== r.rawBody ||
            source.slice(r.bodyStart - 3, r.bodyStart) !== '"""' ||
            source.slice(r.bodyEnd, r.bodyEnd + 3) !== '"""'
        ) {
            log.error(
                `registry write: offset guard tripped for ${r.label} in ${registry.filePath} — aborting this edit`
            );
            continue;
        }

        if (r.newBody === r.rawBody) {
            continue;
        }
        source =
            source.slice(0, r.bodyStart) +
            r.newBody +
            source.slice(r.bodyEnd);
        changed = true;
        appliedOffsets.add(offsetKey);
        log.info(`registry update: ${r.label} in ${registry.filePath}`);
    }

    if (!changed) {
        return false;
    }

    try {
        fs.writeFileSync(registry.filePath, source, 'utf8');
    } catch (err) {
        log.error(`failed to write registry ${registry.filePath}`, err);
        return false;
    }

    // Force a re-parse on the next load; our cached copy is now stale.
    invalidateRegistryCache(registry.filePath);
    return true;
}

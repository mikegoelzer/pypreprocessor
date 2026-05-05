/**
 * templateUtil.ts
 *
 * Python `string.Template` rendering plus the anchor-based algorithm that
 * mirrors user edits made inside a rendered expansion back into the template
 * body in `trace_registry.py`.
 *
 * ──────────────────────────────────────────────────────────────────
 *  Template syntax (matches Python's string.Template, strict mode)
 * ──────────────────────────────────────────────────────────────────
 *   $$             → literal `$`
 *   $identifier    → substitute mapping[identifier]
 *   ${identifier}  → substitute mapping[identifier]
 *   $<anything else> or bare trailing $  → error
 *
 * ──────────────────────────────────────────────────────────────────
 *  Anchor algorithm (applyEditToTemplate)
 * ──────────────────────────────────────────────────────────────────
 * The template body contains some "anchor lines" (lines mentioning the
 * placeholder) and some "free lines" (lines that don't). When a user
 * expands a TRACE_STATE(...) at a specific key, we render the template
 * with the placeholder set to that key. The rendered form is what the
 * user sees and edits.
 *
 * When syncing back, we pair each anchor line in the template with its
 * rendered occurrence in the edited body (in order). Everything between
 * anchors is "free" and is replaced verbatim into the template.
 *
 * Anchors must appear in the same order, with the same multiplicity, and
 * with their rendered text intact. Anything else is rejected so we never
 * leak a substituted key back into the template.
 */

const TEMPLATE_SUB_RE =
    /\$(?:(\$)|\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*)|(.|$))/g;

/**
 * Render a `string.Template`-style body. Strict: unmapped / malformed
 * placeholders throw. The caller is responsible for catching and logging.
 */
export function renderTemplate(body: string, mapping: Record<string, string>): string {
    return body.replace(TEMPLATE_SUB_RE, (full, dollar, braced, bare, bad) => {
        if (dollar === '$') { return '$'; }
        const name = braced ?? bare;
        if (!name) {
            throw new Error(
                `template: invalid $ escape near "${full.slice(0, 10)}" ` +
                `(bad=${JSON.stringify(bad)})`
            );
        }
        if (!Object.prototype.hasOwnProperty.call(mapping, name)) {
            throw new Error(`template: missing mapping for $${name}`);
        }
        return mapping[name];
    });
}

/**
 * Does this line reference the given placeholder (outside `$$` escapes)?
 */
export function hasPlaceholder(line: string, placeholder: string): boolean {
    TEMPLATE_SUB_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TEMPLATE_SUB_RE.exec(line)) !== null) {
        if (m[1] === '$') { continue; }
        const name = m[2] ?? m[3];
        if (name === placeholder) { return true; }
    }
    return false;
}

/**
 * Strip exactly `markerIndent` off the front of each non-blank line. If a
 * line doesn't start with that prefix (e.g. because the user shifted the
 * indent a bit), we leave it alone — the anchor algorithm will reject any
 * truly-broken case on the compare step.
 *
 * Blank lines are normalized to "" so trailing whitespace doesn't confuse
 * anchor matching.
 */
export function stripMarkerIndent(lines: string[], markerIndent: string): string[] {
    return lines.map((line) => {
        if (line.trim() === '') { return ''; }
        if (markerIndent !== '' && line.startsWith(markerIndent)) {
            return line.slice(markerIndent.length);
        }
        return line;
    });
}

/**
 * Common leading whitespace across all non-blank lines. Returns "" if the
 * list is empty or any non-blank line has no leading whitespace.
 */
export function commonIndent(lines: string[]): string {
    let min: string | null = null;
    for (const line of lines) {
        if (line.trim() === '') { continue; }
        const lead = line.match(/^[ \t]*/)?.[0] ?? '';
        if (min === null) { min = lead; continue; }
        let k = 0;
        const limit = Math.min(min.length, lead.length);
        while (k < limit && min[k] === lead[k]) { k++; }
        min = min.slice(0, k);
        if (min === '') { break; }
    }
    return min ?? '';
}

/** Apply `prefix` to every non-blank line; blanks stay empty. */
export function applyIndent(lines: string[], prefix: string): string[] {
    if (prefix === '') { return [...lines]; }
    return lines.map((line) => (line.trim() === '' ? '' : prefix + line));
}

export type ApplyEditResult =
    | { ok: true; newTemplateLines: string[] }
    | { ok: false; reason: string };

/**
 * Given the original template body lines (with `$placeholder` intact), the
 * placeholder name + its substituted value, and the user-edited lines
 * (already indent-stripped), produce the new template body lines.
 *
 * The returned lines still contain the placeholder verbatim at the anchor
 * positions — only the "free" segments between anchors are updated.
 *
 * Returns `{ok: false}` if the edit would corrupt the template:
 *   - deleted an anchor line,
 *   - duplicated an anchor line (count mismatch),
 *   - reordered anchor lines,
 *   - edited an anchor line's rendered text.
 */
export function applyEditToTemplate(
    templateLines: string[],
    placeholder: string,
    substValue: string,
    editedLines: string[]
): ApplyEditResult {
    // Which template lines are anchors, and what do they render to?
    const anchorIdx: number[] = [];
    const rendered: string[] = templateLines.map((l) =>
        renderTemplate(l, { [placeholder]: substValue })
    );
    for (let i = 0; i < templateLines.length; i++) {
        if (hasPlaceholder(templateLines[i], placeholder)) {
            anchorIdx.push(i);
        }
    }

    // Multiplicity check per unique rendered-anchor string. Catches both
    // deletions and duplications in one pass.
    const anchorCountsTemplate = new Map<string, number>();
    for (const ti of anchorIdx) {
        const r = rendered[ti];
        anchorCountsTemplate.set(r, (anchorCountsTemplate.get(r) ?? 0) + 1);
    }
    for (const [text, wantCount] of anchorCountsTemplate) {
        let have = 0;
        for (const line of editedLines) {
            if (line === text) { have++; }
        }
        if (have !== wantCount) {
            return {
                ok: false,
                reason:
                    `anchor line "${text}" occurs ${have}× in edit but ` +
                    `${wantCount}× in template (cannot add/remove/duplicate placeholder lines)`,
            };
        }
    }

    // Walk template anchors in order, match each to the leftmost unmatched
    // occurrence in editedLines. Order violations show up as "not found".
    const anchorEditPos: number[] = [];
    let searchStart = 0;
    for (const ti of anchorIdx) {
        const expected = rendered[ti];
        let found = -1;
        for (let j = searchStart; j < editedLines.length; j++) {
            if (editedLines[j] === expected) { found = j; break; }
        }
        if (found === -1) {
            return {
                ok: false,
                reason: `anchor line "${expected}" out of order or missing in edited body`,
            };
        }
        anchorEditPos.push(found);
        searchStart = found + 1;
    }

    // Splice: free segments from edit + anchors from template.
    const result: string[] = [];
    let prevEditCut = 0;
    let prevTemplCut = 0;
    for (let a = 0; a < anchorIdx.length; a++) {
        const ti = anchorIdx[a];
        const ei = anchorEditPos[a];
        for (let j = prevEditCut; j < ei; j++) {
            result.push(editedLines[j]);
        }
        result.push(templateLines[ti]);
        prevEditCut = ei + 1;
        prevTemplCut = ti + 1;
    }
    // Tail segment after the last anchor.
    for (let j = prevEditCut; j < editedLines.length; j++) {
        result.push(editedLines[j]);
    }
    // `prevTemplCut` is referenced only for symmetry; nothing past the last
    // anchor in the template is preserved (the tail edit segment is the
    // authoritative replacement).
    void prevTemplCut;
    return { ok: true, newTemplateLines: result };
}

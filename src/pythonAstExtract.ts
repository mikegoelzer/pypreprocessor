/**
 * pythonAstExtract.ts
 *
 * Uses Python's built-in `ast` module (via a spawned subprocess) to extract
 * loop-based registry registrations from a `trace_registry.py` file.
 *
 * The Python script is embedded as a string so no extra file needs bundling.
 * We fall back to an empty result (with a warning) if Python is not available.
 */

import { spawnSync } from 'child_process';
import * as log from './log';

// ─── embedded Python script ───────────────────────────────────────────
// Indented with spaces so the TypeScript template literal doesn't fight
// with Python's indentation-sensitivity.
const EXTRACT_SCRIPT = `\
import ast, json, sys

def str_val(n):
    """Return the string value of a string literal node, or None."""
    if isinstance(n, ast.Constant) and isinstance(n.value, str):
        return n.value
    # Python < 3.8 compatibility
    if hasattr(ast, 'Str') and isinstance(n, ast.Str):
        return n.s
    return None

def extract(fp):
    with open(fp, 'r', encoding='utf-8') as f:
        source = f.read()
    tree = ast.parse(source, filename=fp)

    # Collect named list-of-strings assignments for bare-name iterables:
    #   PHASES = ["A", "B", ...]
    list_assigns = {}
    for node in ast.walk(tree):
        if (isinstance(node, ast.Assign) and
                len(node.targets) == 1 and
                isinstance(node.targets[0], ast.Name) and
                isinstance(node.value, ast.List)):
            items = [str_val(e) for e in node.value.elts]
            if items and all(v is not None for v in items):
                list_assigns[node.targets[0].id] = items

    loops = []

    # Only look at top-level statements — registry loops are never nested.
    for node in tree.body:
        if not isinstance(node, ast.For):
            continue
        if not isinstance(node.target, ast.Name):
            continue
        lv = node.target.id  # loop variable, e.g. _phase

        # Resolve the iterable to a flat list of strings.
        if isinstance(node.iter, ast.List):
            phases = [str_val(e) for e in node.iter.elts]
            if any(v is None for v in phases):
                continue  # skip if any item is not a plain string literal
        elif isinstance(node.iter, ast.Name):
            phases = list_assigns.get(node.iter.id)
            if phases is None:
                continue
        else:
            continue

        # Scan the loop body for registry.register_X(lv, ...) calls.
        for stmt in node.body:
            if not isinstance(stmt, ast.Expr):
                continue
            call = stmt.value
            if not isinstance(call, ast.Call):
                continue
            if not isinstance(call.func, ast.Attribute):
                continue

            method = call.func.attr           # e.g. "register_state"
            if not method.startswith('register_'):
                continue
            kind = method[len('register_'):]  # e.g. "state"
            if kind not in ('state', 'event', 'block'):
                continue

            # First positional arg must be the loop variable.
            if not call.args or not isinstance(call.args[0], ast.Name):
                continue
            if call.args[0].id != lv:
                continue

            # Second positional arg: detect tmpl.substitute(ph=lv) to capture
            # the template variable name and placeholder keyword.
            tmpl_name = None
            placeholder = None
            if len(call.args) >= 2:
                a2 = call.args[1]
                if (isinstance(a2, ast.Call) and
                        isinstance(a2.func, ast.Attribute) and
                        a2.func.attr == 'substitute' and
                        isinstance(a2.func.value, ast.Name)):
                    tmpl_name = a2.func.value.id
                    for kw in a2.keywords:
                        if isinstance(kw.value, ast.Name) and kw.value.id == lv:
                            placeholder = kw.arg
                            break

            loops.append({
                'kind': kind,
                'phases': phases,
                'template_name': tmpl_name,
                'placeholder': placeholder,
            })

    return loops

try:
    print(json.dumps(extract(sys.argv[1])))
except SyntaxError as e:
    print(json.dumps({'error': str(e)}), file=sys.stderr)
    sys.exit(1)
except Exception as e:
    import traceback
    print(json.dumps({'error': str(e), 'trace': traceback.format_exc()}),
          file=sys.stderr)
    sys.exit(1)
`;

// ─── TypeScript API ───────────────────────────────────────────────────

export interface LoopRegistration {
    kind: 'state' | 'event' | 'block';
    phases: string[];
    templateName: string | null;
    placeholder: string | null;
}

/** `undefined` = not yet probed; `null` = not found; `string` = command. */
let pythonCmd: string | null | undefined = undefined;

function detectPython(): string | null {
    if (pythonCmd !== undefined) { return pythonCmd; }
    for (const cmd of ['python3', 'python']) {
        const r = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 3000 });
        if (!r.error && r.status === 0) {
            pythonCmd = cmd;
            return cmd;
        }
    }
    pythonCmd = null;
    return null;
}

/**
 * Run the embedded Python AST script against `registryPath` and return every
 * loop-based registration found. Returns `[]` (with a warning) when Python is
 * unavailable or the script fails.
 */
export function extractLoopRegistrations(registryPath: string): LoopRegistration[] {
    const python = detectPython();
    if (!python) {
        log.warn(
            'python3/python not found on PATH — loop-templated registry entries will be skipped. ' +
            'Ensure Python 3 is on your PATH and reload the window.'
        );
        return [];
    }

    const r = spawnSync(python, ['-c', EXTRACT_SCRIPT, registryPath], {
        encoding: 'utf8',
        timeout: 5000,
    });

    if (r.error) {
        log.warn(`Python AST extract error for ${registryPath}: ${r.error.message}`);
        return [];
    }
    if (r.status !== 0) {
        log.warn(
            `Python AST extract exited ${r.status} for ${registryPath}:\n${r.stderr?.trim()}`
        );
        return [];
    }

    let data: unknown;
    try {
        data = JSON.parse(r.stdout);
    } catch {
        log.warn(`Python AST extract: could not parse JSON output for ${registryPath}`);
        return [];
    }

    if (!Array.isArray(data)) {
        const errMsg = (data as { error?: string })?.error;
        log.warn(
            `Python AST extract returned unexpected data for ${registryPath}` +
            (errMsg ? `: ${errMsg}` : '')
        );
        return [];
    }

    // The Python script emits snake_case keys (`template_name`); convert to
    // the camelCase fields used throughout the TypeScript side.
    type RawLoop = {
        kind: 'state' | 'event' | 'block';
        phases: string[];
        template_name: string | null;
        placeholder: string | null;
    };
    return (data as RawLoop[]).map((r) => ({
        kind: r.kind,
        phases: r.phases,
        templateName: r.template_name,
        placeholder: r.placeholder,
    }));
}

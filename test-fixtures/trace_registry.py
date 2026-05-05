"""
Test fixture: minimal trace_registry.py in the pyretire format.

Used for manually exercising the extension — NOT bundled in the VSIX.
Also used by `npm test` (see src/test/registryParser.test.ts).
"""

from string import Template

from pyretire.preprocessor import TraceRegistry

registry = TraceRegistry("fixture")

registry.register_block("import_trace_writers", """\
from ..trace_writers import (
    ACCOUNT_TAXABLE,
    ASSET_STOCK,
    EVENT_STOCK_SELL,
    PHASE_AFTER_REBALANCE,
    PHASE_MONTH_START,
    PHASE_AFTER_INFLATION,
    write_event,
)
""", source="fixture block 0")

registry.register_event("PHASE_AFTER_REBALANCE:EVENT_STOCK_SELL:ACCOUNT_TAXABLE:ASSET_STOCK", """\
if sell_s > 0.0:
    if trace_events is not None: write_event(
        trace_events,
        trace_path_idx,
        PHASE_AFTER_REBALANCE,
        EVENT_STOCK_SELL,
        ACCOUNT_TAXABLE,
        ASSET_STOCK,
        sell_s,
    )
""", source="fixture block 1")

# ── Singleton SHOCK registration ─────────────────────────────────────────
# `register_shock` is keyless — one body per registry. Exercises the
# TRACE_SHOCK() macro marker (empty parens).

registry.register_shock("""\
if trace_shocks is not None:
    write_shock(
        trace_shocks,
        trace_path_idx,
        trace_month_idx,
    )
""", source="fixture shock")

# ── Templated STATE registrations ────────────────────────────────────────
# Each `TRACE_STATE(phase)` in the same directory's *.py files is resolved
# against this template; edits made inside any [EXPANDED] region for one of
# these phases mirror back into the Template("""…""") body below, with the
# `$phase` placeholder lines preserved verbatim.

STATE_ENTRY_TEMPLATE = Template("""\
if trace_states is not None:trace_states(
        trace_path_idx,
        trace_month_idx,
        $phase
    )
""")

for phase in [
    "PHASE_MONTH_START",
    "PHASE_AFTER_REBALANCE",
    "PHASE_AFTER_INFLATION",
]:
    registry.register_state(
        phase,
        STATE_ENTRY_TEMPLATE.substitute(phase=phase),
        source="fixture loop"
    )

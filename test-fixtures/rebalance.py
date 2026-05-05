"""Test fixture: clean source file with unexpanded trace markers."""

# TRACE_BLOCK(import_trace_writers)


def step(state):
    sell_s = state.get("sell_s", 0.0)
    trace_events = state.get("trace_events")
    trace_path_idx = state["trace_path_idx"]

    # TRACE_EVENT(PHASE_AFTER_REBALANCE:EVENT_STOCK_SELL:ACCOUNT_TAXABLE:ASSET_STOCK)

    snapshot = state["snapshot"]
    trace_states = state.get("trace_states")
    trace_month_idx = state["trace_month_idx"]

    # TRACE_STATE(PHASE_MONTH_START)

    # TRACE_STATE(PHASE_AFTER_INFLATION)

    # TRACE_STATE(PHASE_AFTER_REBALANCE)

    # TRACE_SHOCK()
